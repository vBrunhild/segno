/** Asks a model the same questions through each implementation of `Models`. */
import { Effect, Equal, type Layer, Schema } from "effect";
import { Prompt, type Response, Tool, Toolkit } from "effect/ai";
import { Models, withStaleReasoning } from "../agent/models.ts";
import type { ModelName } from "../api.ts";

const tools = Toolkit.make(
  Tool.make("echo", {
    description: "Returns the text",
    parameters: Schema.Struct({ text: Schema.String }),
    success: Schema.String,
  }),
);

const PromptJson = Schema.fromJsonString(Prompt.Prompt);

const expectTrue = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.die(new Error(message));

const toolResult = (
  call: Response.ToolCallPart<string, unknown>,
  turn: number,
  result: string,
) =>
  Prompt.toolMessage({
    content: [
      Prompt.toolResultPart({
        id: call.id,
        name: call.name,
        isFailure: false,
        result,
        providerExecuted: false,
      }),
    ],
    options: { segno: { turn } },
  });

const NOTE = `[Note from the system] Turn 1 is folded. Its summary: you called \`echo\` with \`segno\` and the result was \`segno\`.`;

/**
 * Throws if a reply is wrong. Sends three requests, the last one with a folded turn. Returns their
 * cost in dollars and the reply that went back to the model beside the folded turn.
 */
export const checkModelsContract = <E>(
  layer: Layer.Layer<Models, E>,
  model: ModelName,
) =>
  Effect.gen(function* () {
    const models = yield* Models;
    const languageModel = yield* models.languageModel({
      model,
      thinking: "low",
      promptCache: "short",
      sessionId: crypto.randomUUID(),
    });

    const ask = Effect.fn("ask")(function* (
      messages: ReadonlyArray<Prompt.Message>,
    ) {
      const { content } = yield* languageModel.generateText({
        prompt: Prompt.fromMessages(messages),
        toolkit: tools,
        disableToolCallResolution: true,
        toolCallValidation: "deferred",
      });

      const finish = content.find((part) => part.type === "finish");
      if (finish === undefined)
        return yield* Effect.die(new Error("The reply has no finish part"));

      const { cost } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ cost: Schema.Finite }),
      )(finish.metadata["segno"]);

      // A saved conversation goes through JSON.
      const reply = yield* Schema.encodeEffect(PromptJson)(
        Prompt.fromResponseParts(content),
      ).pipe(Effect.flatMap((json) => Schema.decodeEffect(PromptJson)(json)));

      return { content, finish, cost, messages: reply.content };
    });

    const askForEcho = Effect.fn("askForEcho")(function* (
      messages: ReadonlyArray<Prompt.Message>,
      text: string,
    ) {
      const reply = yield* ask(messages);
      const { inputTokens, outputTokens } = reply.finish.usage;
      const calls = reply.content.filter((part) => part.type === "tool-call");

      const [call] = calls;
      if (call === undefined || calls.length !== 1)
        return yield* Effect.die(
          new Error(`The model made ${calls.length} calls, not 1`),
        );
      yield* expectTrue(call.name === "echo", `It called "${call.name}"`);
      yield* expectTrue(
        Equal.equals(call.params, { text }),
        `It did not call \`echo\` with "${text}"`,
      );
      yield* expectTrue(
        reply.finish.reason === "tool-calls",
        `The finish reason is "${reply.finish.reason}"`,
      );
      yield* expectTrue((inputTokens.total ?? 0) > 0, "No input tokens");
      yield* expectTrue((outputTokens.total ?? 0) > 0, "No output tokens");

      return { ...reply, call };
    });

    const question = Prompt.make([
      { role: "system", content: "You test a program. Follow the user." },
      {
        role: "user",
        content:
          "Call the tool `echo` with the text `segno` and wait for its result. Then call `echo` with the text `fold` in a second reply. Then repeat the last result as text, without a call.",
      },
    ]).content;

    const first = yield* askForEcho(question, "segno");
    const second = yield* askForEcho(
      [...question, ...first.messages, toolResult(first.call, 1, "segno")],
      "fold",
    );

    const third = yield* ask([
      ...question,
      Prompt.userMessage({ content: [Prompt.textPart({ text: NOTE })] }),
      ...second.messages.map((message) => withStaleReasoning(message)),
      toolResult(second.call, 2, "fold"),
    ]);
    yield* expectTrue(
      third.content.some((part) => part.type === "text" && part.text !== ""),
      "The last reply has no text",
    );
    yield* expectTrue(
      third.content.every((part) => part.type !== "tool-call"),
      "The last reply calls a tool",
    );

    return {
      cost: first.cost + second.cost + third.cost,
      keptReply: second.messages.flatMap((message) =>
        message.role === "assistant" ? message.content : [],
      ),
    };
  }).pipe(Effect.provide(layer));
