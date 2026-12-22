/** An agent whose model replies and tool results are workflow steps. */
import { Context, Effect, Schema, Stream } from "effect";
import { LanguageModel, Prompt, Tool, type Toolkit } from "effect/ai";
import { Activity } from "effect/workflow";

export type Prices = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

/** What the agent needs from its worker process. */
export class Worker extends Context.Service<
  Worker,
  {
    /** A new ID for each process. */
    readonly id: string;
    /** Dollars per million tokens. */
    readonly prices: Prices;
  }
>()("segno/Worker") {}

export class AgentFailed extends Schema.TaggedError<AgentFailed>()(
  "AgentFailed",
  { reason: Schema.String },
) {}

const ToolCall = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  params: Schema.Json,
});
const ModelReply = Schema.Struct({
  text: Schema.String,
  toolCalls: Schema.Array(ToolCall),
  prompt: Schema.toEncoded(Prompt.Prompt),
  /** In dollars. */
  cost: Schema.Finite,
  /** An earlier process sent this request too, and its cost is unknown. */
  costIncomplete: Schema.Boolean,
});
const ToolOutput = Schema.Struct({
  isFailure: Schema.Boolean,
  result: Schema.Json,
});

const INTERRUPTED =
  "This tool was interrupted and may have run. Check its effect before you call it again.";

/** Saves which process starts a step. Returns true if another process started it before. */
const startedBefore = Effect.fn(function* (name: string) {
  const worker = yield* Worker;
  const startedBy = yield* Activity.make({
    name: `${name}/start`,
    success: Schema.String,
    execute: Effect.succeed(worker.id),
  });
  return startedBy !== worker.id;
});

const askModel = Effect.fn(function* <Tools extends Record<string, Tool.Any>>(
  name: string,
  prompt: Prompt.Prompt,
  toolkit: Toolkit.WithHandler<Tools>,
) {
  const costIncomplete = yield* startedBefore(name);
  const { prices } = yield* Worker;
  return yield* Activity.make({
    name,
    success: ModelReply,
    error: AgentFailed,
    execute: Effect.gen(function* () {
      const reply = yield* LanguageModel.generateText({
        prompt,
        toolkit: toolkit as Toolkit.WithHandler<any>,
        disableToolCallResolution: true,
      });
      const { inputTokens, outputTokens } = reply.usage;
      const cost =
        ((inputTokens.uncached ?? 0) * prices.input +
          (inputTokens.cacheRead ?? 0) * prices.cacheRead +
          (inputTokens.cacheWrite ?? 0) * prices.cacheWrite +
          (outputTokens.total ?? 0) * prices.output) /
        1_000_000;
      return {
        text: reply.text,
        toolCalls: reply.toolCalls.map(({ id, name, params }) => ({
          id,
          name,
          params: params as Schema.Json,
        })),
        prompt: yield* Schema.encodeEffect(Prompt.Prompt)(
          Prompt.fromResponseParts(reply.content),
        ),
        cost,
        costIncomplete,
      };
    }).pipe(
      Effect.mapError((error) => new AgentFailed({ reason: String(error) })),
      // The model does not run the tools here, so their requirements do not apply.
    ) as Effect.Effect<
      typeof ModelReply.Type,
      AgentFailed,
      LanguageModel.LanguageModel
    >,
  });
});

const runTool = Effect.fn(function* <Tools extends Record<string, Tool.Any>>(
  name: string,
  call: typeof ToolCall.Type,
  toolkit: Toolkit.WithHandler<Tools>,
) {
  const tool = toolkit.tools[call.name];
  if (tool === undefined)
    return { isFailure: true, result: `There is no tool ${call.name}.` };
  const safeToRepeat =
    Context.get(tool.annotations, Tool.Readonly) ||
    Context.get(tool.annotations, Tool.Idempotent);
  const interrupted = !safeToRepeat && (yield* startedBefore(name));
  return yield* Activity.make({
    name,
    success: ToolOutput,
    error: AgentFailed,
    execute: interrupted
      ? Effect.succeed({ isFailure: true, result: INTERRUPTED })
      : (toolkit.handle(call.name, call.params, call.id).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((results) => {
            const last = results.at(-1)!;
            return {
              isFailure: last.isFailure,
              result: last.encodedResult as Schema.Json,
            };
          }),
          Effect.mapError(
            (error) => new AgentFailed({ reason: String(error) }),
          ),
        ) as Effect.Effect<typeof ToolOutput.Type, AgentFailed>),
  });
});

/** Asks the model until it answers without tool calls. `name` must be unique in the run. */
export const ask = Effect.fn(function* <
  Tools extends Record<string, Tool.Any>,
>(options: {
  readonly name: string;
  readonly prompt: string;
  readonly toolkit: Toolkit.WithHandler<Tools>;
  readonly maxTurns: number;
}) {
  let prompt = Prompt.make(options.prompt);
  for (let turn = 1; turn <= options.maxTurns; turn++) {
    const reply = yield* askModel(
      `${options.name}/${turn}/reply`,
      prompt,
      options.toolkit,
    );
    if (reply.toolCalls.length === 0) return reply.text;
    prompt = Prompt.concat(
      prompt,
      yield* Effect.orDie(Schema.decodeEffect(Prompt.Prompt)(reply.prompt)),
    );
    for (const call of reply.toolCalls) {
      const output = yield* runTool(
        `${options.name}/${turn}/tool/${call.id}`,
        call,
        options.toolkit,
      );
      prompt = Prompt.concat(prompt, [
        {
          role: "tool",
          content: [
            { type: "tool-result", id: call.id, name: call.name, ...output },
          ],
        },
      ]);
    }
  }
  return yield* new AgentFailed({ reason: "too many turns" });
});
