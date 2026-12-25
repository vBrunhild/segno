/** Asks a model the same questions through each implementation of `Models`. */
import { Effect, type Layer, Schema } from "effect";
import { Prompt, Tool, Toolkit } from "effect/ai";
import { Models } from "../agent/models.ts";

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

/** Throws if a reply is wrong. Sends two requests and returns their cost in dollars. */
export const checkModelsContract = <E>(
  layer: Layer.Layer<Models, E>,
  model: string,
) =>
  Effect.gen(function* () {
    const models = yield* Models;
    const languageModel = yield* models.languageModel({
      model,
      thinking: "low",
      promptCache: "short",
      sessionId: crypto.randomUUID(),
    });

    const ask = Effect.fn("ask")(function* (prompt: Prompt.Prompt) {
      const { content } = yield* languageModel.generateText({
        prompt,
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

      return { content, finish, cost };
    });

    const question = Prompt.make([
      { role: "system", content: "You test a program. Follow the user." },
      {
        role: "user",
        content:
          "Call the tool `echo` once with the text `segno`. Then repeat its result.",
      },
    ]);
    const first = yield* ask(question);
    const { inputTokens, outputTokens } = first.finish.usage;
    const call = first.content.find((part) => part.type === "tool-call");

    if (call?.name !== "echo")
      return yield* Effect.die(new Error("The model did not call `echo`"));
    yield* expectTrue(
      first.finish.reason === "tool-calls",
      `The finish reason is "${first.finish.reason}"`,
    );
    yield* expectTrue((inputTokens.total ?? 0) > 0, "No input tokens");
    yield* expectTrue((outputTokens.total ?? 0) > 0, "No output tokens");

    // A saved conversation goes through JSON.
    const reply = yield* Schema.encodeEffect(PromptJson)(
      Prompt.fromResponseParts(first.content),
    ).pipe(Effect.flatMap((json) => Schema.decodeEffect(PromptJson)(json)));

    const second = yield* ask(
      Prompt.fromMessages([
        ...question.content,
        ...reply.content,
        Prompt.toolMessage({
          content: [
            Prompt.toolResultPart({
              id: call.id,
              name: call.name,
              isFailure: false,
              result: "segno",
              providerExecuted: false,
            }),
          ],
        }),
      ]),
    );

    return first.cost + second.cost;
  }).pipe(Effect.provide(layer));
