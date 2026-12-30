/** Agents that work in turns until they answer. Each model reply and tool result is a step. */
import {
  Context,
  Duration,
  Effect,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { AiError, Prompt, Response, Tool, Toolkit } from "effect/ai";
import { Activity, DurableDeferred, WorkflowEngine } from "effect/workflow";
import { createHash } from "node:crypto";
import type { ModelName } from "../api.ts";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { RunEvents } from "../run-events.ts";
import { claimName } from "../used-names.ts";
import { Bash, bashLayer, withRestartNote } from "./bash.ts";
import { compactionTools, makeTranscript } from "./compaction.ts";
import {
  type ConversationOptions,
  isConversationTooLong,
  Models,
  type PromptCache,
  type Thinking,
} from "./models.ts";
import { limitChangedSignal, RunBudget } from "./run-budget.ts";

export { ModelName } from "../api.ts";
export { Bash, Checkout } from "./bash.ts";

export class TooManyTurns extends Schema.TaggedError<
  TooManyTurns,
  { readonly brand: unique symbol }
>()("TooManyTurns", { agent: Schema.String, maxTurns: Schema.Int }) {}

/** The token limit cut off two replies in sequence. */
export class ReplyCutOff extends Schema.TaggedError<
  ReplyCutOff,
  { readonly brand: unique symbol }
>()("ReplyCutOff", { agent: Schema.String }) {}

/** The request failed, and a retry did not help or cannot help. */
export class ModelFailed extends Schema.TaggedError<
  ModelFailed,
  { readonly brand: unique symbol }
>()("ModelFailed", { agent: Schema.String, reason: Schema.String }) {}

/** The provider blocked the reply with a content filter. */
export class ReplyRefused extends Schema.TaggedError<
  ReplyRefused,
  { readonly brand: unique symbol }
>()("ReplyRefused", { agent: Schema.String }) {}

/** The conversation does not fit into the model. */
export class ConversationTooLong extends Schema.TaggedError<
  ConversationTooLong,
  { readonly brand: unique symbol }
>()("ConversationTooLong", { agent: Schema.String, reason: Schema.String }) {}

/** The run is at its cost limit, and the conversation has `atCostLimit: "fail"`. */
export class CostLimitReached extends Schema.TaggedError<
  CostLimitReached,
  { readonly brand: unique symbol }
>()("CostLimitReached", { agent: Schema.String }) {}

const RequestError = Schema.Union([
  ModelFailed,
  ReplyRefused,
  ConversationTooLong,
]);

export const AskError = Schema.Union([
  ModelFailed,
  ReplyRefused,
  ReplyCutOff,
  TooManyTurns,
  ConversationTooLong,
  CostLimitReached,
]);
export type AskError = typeof AskError.Type;

const ANSWER = "answer";
const RESERVED_NAMES = [ANSWER, Bash.name, ...Object.keys(compactionTools)];

const REPLY_LIMIT = Duration.minutes(10);
/** Before the second send and each later one. */
const RETRY_WAITS = [1, 2, 4, 8].map((seconds) => Duration.seconds(seconds));
/** A provider can ask for hours, for example until a quota resets. */
const LONGEST_WAIT = Duration.minutes(5);

/** By default, the engine runs a step up to 11 times if it ends in an interrupt. */
const NO_RETRY = Schedule.recurs(0);

/** In each request of a workflow, because new Claude models refuse a forced tool call. */
const HOW_TO_END =
  "When the work is done, call the tool `answer` with your result. Do not write the result as text first.";
const CONTINUE = "Continue, or call the tool `answer` with your result.";
const CUT_OFF =
  "The token limit cut off your reply. Nothing of it ran. Send a shorter reply.";
const ANSWER_REFUSED =
  "Segno did not accept this answer, because you have not seen the results of the other calls. Read them, then call `answer` again, alone.";

const INTERRUPTED =
  "This tool was interrupted and may have run. Check its effect before you call it again.";

const Reply = Schema.Struct({
  prompt: Prompt.Prompt,
  finishReason: Response.FinishReason,
  model: Schema.String,
  usage: Response.Usage,
  /** In dollars. Null if the provider did not report it. */
  cost: Schema.NullOr(Schema.Finite),
});

const ToolOutput = Schema.Struct({
  isFailure: Schema.Boolean,
  result: Schema.Json,
});
type ToolOutput = typeof ToolOutput.Type;

const failure = (result: Schema.Json): ToolOutput => ({
  isFailure: true,
  result,
});

const decodeCost = Schema.decodeUnknownOption(
  Schema.Struct({ cost: Schema.Finite }),
);

/**
 * The tools of an agent without their exact types, because the loop finds a tool by the name
 * that the model sent. `ask` provides the services of the handlers.
 */
interface AgentTools {
  readonly tools: Readonly<Record<string, Tool.Any>>;
  readonly handle: (
    name: string,
    params: unknown,
    callId: string,
  ) => Effect.Effect<
    Stream.Stream<Tool.HandlerResult<Tool.Any>, NonNullable<unknown>>,
    AiError.AiError
  >;
}

/** Segno has the handler of `Bash`. The workflow provides its `Checkout`. */
type ToolServices<Tools extends ReadonlyArray<Tool.Any>> =
  | Exclude<
      Tool.HandlersFor<Toolkit.ToolsByName<Tools>>,
      Tool.HandlersFor<Toolkit.ToolsByName<[typeof Bash]>>
    >
  | Tool.HandlerServices<Tools[number]>;

type StepServices =
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance;

type Output = Schema.Struct<Schema.Struct.Fields> & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

export interface Conversation<Answer> {
  /** `name` is unique in the run. */
  readonly ask: (options: {
    readonly name: string;
    readonly prompt: string;
  }) => Effect.Effect<Answer, AskError, StepServices>;
}

/*
 * The steps are uninterruptible. An approval in another branch of the workflow interrupts the
 * body and replays it, so a step that is not saved yet would run a second time.
 */

/** `wait` suspends the run until a person sets a higher limit. */
export type AtCostLimit = "wait" | "fail";

interface Turn {
  readonly agent: string;
  readonly ask: string;
  readonly turn: number;
}

const stepOf = ({ agent, ask, turn }: Turn) => `agent/${agent}/${ask}/${turn}`;

/** Saves and returns the worker that started the step first. */
const recordStart = Effect.fn("Agent.recordStart")(function* (step: string) {
  const { id } = yield* ProcessWorker;

  return yield* Activity.make({
    name: `${step}/start`,
    success: ProcessWorkerId,
    execute: Effect.succeed(id),
  }).pipe(Effect.uninterruptible);
});

const noReplyInTime = Effect.fail(
  AiError.make({
    module: "Agent",
    method: "ask",
    reason: new AiError.InternalProviderError({
      description: `No complete reply after ${Duration.format(REPLY_LIMIT)}`,
    }),
  }),
);

const withRetries = Effect.fn("Agent.withRetries")(function* <A, R>(
  send: Effect.Effect<A, AiError.AiError, R>,
) {
  for (const wait of RETRY_WAITS) {
    const reply = yield* Effect.result(send);
    if (Result.isSuccess(reply)) return reply.success;

    const { isRetryable, retryAfter = Duration.zero } = reply.failure;
    const isTooLong = Duration.isGreaterThan(retryAfter, LONGEST_WAIT);
    if (!isRetryable || isTooLong) return yield* reply.failure;

    yield* Effect.sleep(Duration.max(wait, retryAfter));
  }

  return yield* send;
});

const checkBudget = Effect.fn("Agent.checkBudget")(function* (options: {
  readonly step: string;
  readonly agent: string;
  readonly atCostLimit: AtCostLimit;
}) {
  const { step, agent, atCostLimit } = options;
  const budget = yield* RunBudget;

  for (let attempt = 1; ; attempt++) {
    const check = `${step}/budget/${attempt}`;
    const isAllowed = yield* Activity.make({
      name: check,
      success: Schema.Boolean,
      execute: budget.allowsRequest(check),
    }).pipe(Effect.uninterruptible);
    if (isAllowed) return;
    if (atCostLimit === "fail") return yield* new CostLimitReached({ agent });

    yield* DurableDeferred.await(limitChangedSignal(check));
  }
});

const sendRequest = Effect.fn("Agent.sendRequest")(function* (options: {
  readonly turn: Turn;
  readonly conversation: ConversationOptions;
  readonly messages: ReadonlyArray<Prompt.Message>;
  readonly toolkit: Toolkit.WithHandler<{}>;
  readonly atCostLimit: AtCostLimit;
}) {
  const { turn, conversation, messages, toolkit, atCostLimit } = options;
  const { agent } = turn;
  const { model } = conversation;
  const step = `${stepOf(turn)}/request`;
  const models = yield* Models;
  const budget = yield* RunBudget;
  const events = yield* RunEvents;
  const { work } = yield* ProcessWorker;
  yield* checkBudget({ step, agent, atCostLimit });

  return yield* Activity.make({
    name: step,
    success: Reply,
    error: RequestError,
    interruptRetryPolicy: NO_RETRY,
    execute: Effect.gen(function* () {
      const languageModel = yield* models.languageModel(conversation);
      const { content, finishReason, usage } =
        yield* languageModel.generateText({
          prompt: Prompt.fromMessages(messages),
          toolkit,
          disableToolCallResolution: true,
          toolCallValidation: "deferred",
        });

      const finish = content.find((part) => part.type === "finish");
      const cost = decodeCost(finish?.metadata["segno"]);

      return {
        prompt: Prompt.fromResponseParts(content),
        finishReason,
        model,
        usage,
        cost: cost._tag === "Some" ? cost.value.cost : null,
      };
    }).pipe(
      Effect.timeoutOrElse({
        duration: REPLY_LIMIT,
        orElse: () => noReplyInTime,
      }),
      (send) => budget.record({ step, model }, send),
      (send) =>
        events
          .record({ _tag: "RequestStarted", ...turn, model })
          .pipe(Effect.andThen(send)),
      Effect.tap(({ finishReason, cost, usage }) =>
        events.record({
          _tag: "RequestEnded",
          ...turn,
          finishReason,
          cost,
          inputTokens: usage.inputTokens.total ?? null,
          outputTokens: usage.outputTokens.total ?? null,
        }),
      ),
      Effect.tapError(({ message }) =>
        events.record({ _tag: "RequestFailed", ...turn, reason: message }),
      ),
      withRetries,
      Effect.mapError(({ reason, message }) => {
        if (reason._tag === "ContentPolicyError")
          return new ReplyRefused({ agent });
        if (isConversationTooLong(reason))
          return new ConversationTooLong({ agent, reason: message });

        return new ModelFailed({ agent, reason: message });
      }),
    ),
  }).pipe(Effect.uninterruptible, work);
});

/** The agent can react to an expected failure. A defect is a bug and fails the run. */
const failureForAgent = (tool: Tool.Any | undefined, error: unknown) => {
  if (AiError.isAiError(error)) return Effect.succeed(failure(error.message));
  if (tool === undefined) return Effect.die(error);

  const schema = tool.failureSchema as Schema.Codec<unknown>;

  return Schema.encodeEffect(Schema.toCodecJson(schema))(error).pipe(
    Effect.map((encoded) => failure(encoded)),
    Effect.orDie,
  );
};

/** The model chooses the name, so it can also be `constructor`. */
const findTool = ({ tools }: AgentTools, name: string) =>
  Object.hasOwn(tools, name) ? tools[name] : undefined;

const inWork = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  ProcessWorker.use(({ work }) => work(effect));

const hasAnnotation = (
  tool: Tool.Any | undefined,
  annotation: typeof Tool.Readonly,
) => tool !== undefined && Context.get(tool.annotations, annotation);

const isReadonly = (tool: Tool.Any | undefined) =>
  hasAnnotation(tool, Tool.Readonly);

const isSafeToRepeat = (tool: Tool.Any | undefined) =>
  isReadonly(tool) || hasAnnotation(tool, Tool.Idempotent);

// The start and the call are one piece of work. A pause between them would look like a call that a
// crash interrupted.
const runTool = Effect.fn("Agent.runTool")(function* (
  turn: Turn,
  index: number,
  call: Prompt.ToolCallPart,
  toolkit: AgentTools,
) {
  const step = `${stepOf(turn)}/tool/${index}`;
  const tool = findTool(toolkit, call.name);
  const events = yield* RunEvents;
  const { id } = yield* ProcessWorker;
  const startedBy = yield* recordStart(step);

  const mayHaveRun =
    startedBy !== id && tool !== undefined && !isSafeToRepeat(tool);

  const handle = toolkit.handle(call.name, call.params, call.id).pipe(
    Effect.flatMap((results) => Stream.runCollect(results)),
    Effect.flatMap((results) => {
      const last = results.findLast(({ preliminary }) => !preliminary);
      if (last === undefined)
        return Effect.die(new Error(`"${call.name}" gave no result`));

      return Effect.succeed({
        isFailure: last.isFailure,
        result: AiError.isAiError(last.result)
          ? last.result.message
          : (last.encodedResult as Schema.Json),
      });
    }),
    Effect.catch((error) => failureForAgent(tool, error)),
  );

  const output = mayHaveRun ? Effect.succeed(failure(INTERRUPTED)) : handle;
  const event = { ...turn, index, tool: call.name };

  return yield* Activity.make({
    name: step,
    success: ToolOutput,
    interruptRetryPolicy: NO_RETRY,
    execute: Effect.gen(function* () {
      yield* events.record({ _tag: "ToolStarted", ...event });
      const { isFailure, result } = yield* output;
      yield* events.record({ _tag: "ToolEnded", ...event, isFailure });

      if (tool?.name !== Bash.name) return { isFailure, result };

      return { isFailure, result: yield* withRestartNote(result) };
    }),
  }).pipe(Effect.uninterruptible);
}, inWork);

/** Segno answers these calls itself, without a step. */
const isForSegno = ({ name }: Prompt.ToolCallPart) =>
  name === ANSWER || Object.hasOwn(compactionTools, name);

/** Runs the calls that are not for Segno. Each output has the index of its call. */
const runTools = Effect.fn("Agent.runTools")(function* (
  turn: Turn,
  calls: ReadonlyArray<Prompt.ToolCallPart>,
  toolkit: AgentTools,
) {
  const toRun = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => !isForSegno(call));
  const canRunInParallel = toRun.every(({ call }) =>
    isReadonly(findTool(toolkit, call.name)),
  );

  const outputs = yield* Effect.forEach(
    toRun,
    ({ call, index }) =>
      runTool(turn, index, call, toolkit).pipe(
        Effect.map((output) => [index, output] as const),
      ),
    { concurrency: canRunInParallel ? "unbounded" : 1 },
  );

  return new Map(outputs);
});

const toolResult = (
  { id, name }: Prompt.ToolCallPart,
  output: ToolOutput,
): Prompt.ToolResultPart =>
  Prompt.toolResultPart({ id, name, ...output, providerExecuted: false });

const toolCallsOf = (reply: Prompt.Prompt) =>
  reply.content.flatMap((message) =>
    message.role === "assistant"
      ? message.content.filter((part) => part.type === "tool-call")
      : [],
  );

function checkTools(tools: ReadonlyArray<Tool.Any>) {
  for (const tool of tools) {
    if (tool === Bash) continue;

    const { name, needsApproval } = tool;
    if (RESERVED_NAMES.includes(name))
      throw new Error(`Segno reserves the tool name "${name}"`);
    if (needsApproval !== undefined && needsApproval !== false)
      throw new Error(
        `The tool "${name}" needs an approval, which agents do not support`,
      );
  }
}

export function make<
  const Tools extends ReadonlyArray<Tool.Any>,
  Answer extends Output,
>(
  agent: string,
  definition: {
    readonly instructions: string;
    readonly tools: Tools;
    readonly output: Answer;
    /** For each `ask`. */
    readonly maxTurns: number;
  },
) {
  const { instructions, tools, output, maxTurns } = definition;
  checkTools(tools);

  const answerTool = Tool.make(ANSWER, {
    description:
      "Ends your work and returns your result. A reply with only text does not end your work. Call this tool alone.",
    parameters: output,
  });
  const decodeAnswer = Schema.decodeUnknownEffect(Schema.toCodecJson(output));

  /** Begins an empty conversation. It sends nothing to the model. */
  const start = Effect.fn("Agent.start")(function* (options: {
    /** For example `radius/claude-sonnet-5-6`. */
    readonly model: ModelName;
    readonly thinking?: Thinking;
    readonly promptCache?: PromptCache;
    readonly atCostLimit?: AtCostLimit;
  }): Effect.fn.Return<
    Conversation<Answer["Type"]>,
    never,
    Models | RunBudget | RunEvents | ProcessWorker | ToolServices<Tools>
  > {
    const {
      model,
      thinking = "medium",
      promptCache = "short",
      atCostLimit = "wait",
    } = options;
    const services = yield* Effect.context<
      Models | RunBudget | RunEvents | ProcessWorker | ToolServices<Tools>
    >();

    const toolkit = (yield* Toolkit.make(...tools).pipe(
      Effect.provide(bashLayer),
    )) as unknown as AgentTools;
    const offered: Toolkit.WithHandler<{}> = {
      tools: { ...toolkit.tools, ...compactionTools, [ANSWER]: answerTool },
      handle: () => Effect.die(new Error("A request must not run a tool")),
    };

    const oneAsk = yield* Semaphore.make(1);
    const transcript = makeTranscript(instructions);
    let sessionId: string | undefined;

    const outputForSegno = ({ name, params }: Prompt.ToolCallPart) => {
      if (name === ANSWER) return failure(ANSWER_REFUSED);

      const output: Result.Result<Schema.Json, string> =
        name === compactionTools.compress.name
          ? transcript.compress(params)
          : transcript.restore(params);

      return Result.isSuccess(output)
        ? { isFailure: false, result: output.success }
        : failure(output.failure);
    };

    const answerOf = Effect.fn("Agent.ask")(function* (
      name: string,
      prompt: string,
    ) {
      yield* claimName(`request "${name}" to the agent "${agent}"`);

      const { executionId } = yield* WorkflowEngine.WorkflowInstance;
      sessionId ??= createHash("sha256")
        .update(`${executionId}/${agent}/${name}`)
        .digest("hex")
        .slice(0, 32);
      const conversation = { model, thinking, promptCache, sessionId };

      const savedPrompt = yield* Activity.make({
        name: `agent/${agent}/${name}/prompt`,
        success: Schema.String,
        execute: Effect.succeed(prompt),
      }).pipe(Effect.uninterruptible);

      transcript.addRequest([savedPrompt, HOW_TO_END].join("\n\n"));
      let wasCutOff = false;

      for (let number = 1; number <= maxTurns; number++) {
        const turn = { agent, ask: name, turn: number };
        const reply = yield* sendRequest({
          turn,
          conversation,
          messages: transcript.messages(),
          toolkit: offered,
          atCostLimit,
        });

        if (reply.finishReason === "content-filter")
          return yield* new ReplyRefused({ agent });

        if (reply.finishReason === "length") {
          if (wasCutOff) return yield* new ReplyCutOff({ agent });

          wasCutOff = true;
          transcript.addTurn({ reply: null, results: [], note: CUT_OFF });
          continue;
        }
        wasCutOff = false;

        const finished = {
          messages: reply.prompt.content,
          outputTokens: reply.usage.outputTokens.total ?? 0,
        };
        const calls = toolCallsOf(reply.prompt);
        const [first] = calls;
        if (first === undefined) {
          transcript.addTurn({ reply: finished, results: [], note: CONTINUE });
          continue;
        }

        if (calls.length === 1 && first.name === ANSWER) {
          const answer = yield* Effect.result(decodeAnswer(first.params));
          const result = Result.isSuccess(answer)
            ? { isFailure: false, result: "Segno accepted the answer." }
            : failure(answer.failure.message);

          transcript.addTurn({
            reply: finished,
            results: [toolResult(first, result)],
            note: null,
          });
          if (Result.isSuccess(answer)) return answer.success;
          continue;
        }

        const outputs = yield* runTools(turn, calls, toolkit);
        // Without a `yield*` until the turn is added, no interrupt leaves a fold without its summary.
        const results = calls.map((call, index) =>
          toolResult(call, outputs.get(index) ?? outputForSegno(call)),
        );
        transcript.addTurn({ reply: finished, results, note: null });
      }

      return yield* new TooManyTurns({ agent, maxTurns });
    });

    return {
      ask: ({ name, prompt }) =>
        answerOf(name, prompt).pipe(Effect.provide(services), (effect) =>
          oneAsk.withPermit(effect),
        ),
    };
  });

  return { start };
}
