/** Builds the conversation of an agent from the saved steps of a run. */
import { Option, Schema } from "effect";
import type { Conversation, ConversationPart } from "../api.ts";

interface StepReply {
  readonly name: string;

  /** The reply in the format of Effect, as JSON. */
  readonly reply: string;
}

const decodeStepValue = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      value: Schema.Struct({
        exit: Schema.TaggedStruct("Success", { value: Schema.Json }),
      }),
    }),
  ),
);

const decodePrompt = Schema.decodeUnknownOption(Schema.String);

const decodeModelReply = Schema.decodeUnknownOption(
  Schema.Struct({
    prompt: Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ content: Schema.Array(Schema.Json) }),
      ),
    }),
  }),
);

const decodePart = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literals(["text", "reasoning"]),
      text: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("tool-call"),
      name: Schema.String,
      params: Schema.Json,
    }),
  ]),
);

const decodeToolOutput = Schema.decodeUnknownOption(
  Schema.Struct({ isFailure: Schema.Boolean, result: Schema.Json }),
);

const toolStep = (turn: number, index: number) => `${turn}/tool/${index}`;

function partsOf(
  turn: number,
  value: Schema.Json,
  values: ReadonlyMap<string, Schema.Json>,
): ReadonlyArray<ConversationPart> {
  const reply = Option.getOrUndefined(decodeModelReply(value));
  if (reply === undefined) return [{ _tag: "Other", value }];

  let toolIndex = 0;

  return reply.prompt.content
    .flatMap(({ content }) => content)
    .flatMap((encoded): ReadonlyArray<ConversationPart> => {
      const part = Option.getOrUndefined(decodePart(encoded));
      if (part === undefined) return [{ _tag: "Other", value: encoded }];

      switch (part.type) {
        case "text":
          return part.text === "" ? [] : [{ _tag: "Text", text: part.text }];

        case "reasoning":
          return part.text === ""
            ? []
            : [{ _tag: "Reasoning", text: part.text }];

        case "tool-call": {
          const saved = values.get(toolStep(turn, toolIndex++));
          const output = Option.getOrUndefined(decodeToolOutput(saved));

          return [
            {
              _tag: "ToolCall",
              tool: part.name,
              params: part.params,
              result:
                output === undefined
                  ? null
                  : { isFailure: output.isFailure, value: output.result },
            },
          ];
        }
      }
    });
}

/** The prefix is `agent/<agent>/<ask>/`. Steps of another `ask` can have the same prefix. */
export function conversationOf(
  prefix: string,
  steps: ReadonlyArray<StepReply>,
): Conversation {
  const values = new Map<string, Schema.Json>();
  for (const { name, reply } of steps) {
    const decoded = Option.getOrUndefined(decodeStepValue(reply));

    if (decoded !== undefined && name.startsWith(prefix))
      values.set(name.slice(prefix.length), decoded.value.exit.value);
  }

  const turns = [...values]
    .flatMap(([name, value]) => {
      const number = /^(\d+)\/request$/.exec(name)?.[1];
      if (number === undefined) return [];

      const turn = Number(number);
      return [{ turn, parts: partsOf(turn, value, values) }];
    })
    .toSorted((a, b) => a.turn - b.turn);

  return {
    prompt: Option.getOrNull(decodePrompt(values.get("prompt"))),
    turns,
  };
}
