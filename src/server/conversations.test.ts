import { expect, test } from "bun:test";
import { conversationOf } from "./conversations.ts";

const PREFIX = "agent/worker/x/";

/** The format in the table of Effect. */
const replyOf = (exit: unknown) =>
  JSON.stringify({ _tag: "Success", value: { _tag: "Complete", exit } });

const saved = (name: string, value: unknown) => ({
  name: PREFIX + name,
  reply: replyOf({ _tag: "Success", value }),
});

const failed = (name: string) => ({
  name: PREFIX + name,
  reply: replyOf({ _tag: "Failure", cause: [] }),
});

const modelReply = (...content: ReadonlyArray<unknown>) => ({
  prompt: { content: [{ role: "assistant", content }] },
});

const call = (name: string) => ({
  type: "tool-call",
  id: "1",
  name,
  params: {},
});

test("each call has the result with its index", () => {
  const conversation = conversationOf(PREFIX, [
    saved("prompt", "Fix it."),
    saved("1/request/budget/1", true),
    saved(
      "1/request",
      modelReply(
        { type: "reasoning", text: "First I look." },
        { type: "text", text: "" },
        call("look"),
        { type: "text", text: "Then I compress." },
        call("compress"),
        call("send"),
      ),
    ),
    saved("1/tool/2/start", "worker-1"),
    saved("1/tool/2", { isFailure: true, result: { reason: "closed" } }),
    saved("1/tool/0", { isFailure: false, result: "a file" }),
  ]);

  expect(conversation).toEqual({
    prompt: "Fix it.",
    turns: [
      {
        turn: 1,
        parts: [
          { _tag: "Reasoning", text: "First I look." },
          {
            _tag: "ToolCall",
            tool: "look",
            params: {},
            result: { isFailure: false, value: "a file" },
          },
          { _tag: "Text", text: "Then I compress." },
          { _tag: "ToolCall", tool: "compress", params: {}, result: null },
          {
            _tag: "ToolCall",
            tool: "send",
            params: {},
            result: { isFailure: true, value: { reason: "closed" } },
          },
        ],
      },
    ],
  });
});

test("unknown formats become other parts, and the other turns stay", () => {
  const image = { type: "image", data: "abc" };

  const conversation = conversationOf(PREFIX, [
    saved("10/request", modelReply({ type: "text", text: "Ten" })),
    saved("2/request", { text: "an old format" }),
    saved("3/request", modelReply(image)),
    failed("4/request"),
    { name: `${PREFIX}5/request`, reply: "not JSON" },
  ]);

  expect(conversation).toEqual({
    prompt: null,
    turns: [
      { turn: 2, parts: [{ _tag: "Other", value: { text: "an old format" } }] },
      { turn: 3, parts: [{ _tag: "Other", value: image }] },
      { turn: 10, parts: [{ _tag: "Text", text: "Ten" }] },
    ],
  });
});

test("the steps of another question do not appear", () => {
  const conversation = conversationOf(PREFIX, [
    saved("1/prompt", "The prompt of x/1"),
    saved("1/1/request", modelReply({ type: "text", text: "x/1" })),
  ]);

  expect(conversation).toEqual({ prompt: null, turns: [] });
});
