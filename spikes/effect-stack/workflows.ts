/** The FixIssue workflow of spike 3 with an Effect agent. `record` writes to a log outside the database. */
import { Effect, Layer, Schema } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { ClusterSchema } from "effect/cluster";
import {
  Activity,
  DurableClock,
  DurableDeferred,
  Workflow,
} from "effect/workflow";
import { AgentFailed, ask } from "./agent.ts";

type Record = (event: string) => void;

export const Approval = DurableDeferred.make("approval", {
  success: Schema.String,
});

/** Bun.build replaces this value, so two builds stand for two versions of the source. */
const VERSION = process.env.WORKFLOW_VERSION ?? "source";

const step = (record: Record, name: string) =>
  Activity.make({
    name,
    success: Schema.String,
    execute: Effect.sync(() => {
      record(`run ${name}`);
      return `${name} ${VERSION}`;
    }),
  });

const ReadIssue = Tool.make("read_issue", {
  parameters: Schema.Struct({ issue: Schema.Finite }),
  success: Schema.String,
}).annotate(Tool.Readonly, true);
const PostComment = Tool.make("post_comment", {
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.String,
});
const IssueTools = Toolkit.make(ReadIssue, PostComment);

/** Two steps, an agent with two tools, an approval and a cleanup. */
export const FixIssue = Workflow.make("FixIssue", {
  payload: { issue: Schema.Finite },
  success: Schema.String,
  error: AgentFailed,
  idempotencyKey: ({ issue }) => String(issue),
}).annotate(ClusterSchema.ShardGroup, (runId) => runId);

/** Sleeps between two steps. */
export const Sleep = Workflow.make("Sleep", {
  payload: { issue: Schema.Finite },
  success: Schema.String,
  error: AgentFailed,
  idempotencyKey: ({ issue }) => String(issue),
}).annotate(ClusterSchema.ShardGroup, (runId) => runId);

export const workflowsLayer = (record: Record) =>
  Layer.mergeAll(
    FixIssue.toLayer(
      Effect.fn(function* ({ issue }) {
        yield* Workflow.addFinalizer(() =>
          Effect.asVoid(step(record, "cleanup")),
        );
        const prepared = yield* step(record, "prepare");
        const answer = yield* ask({
          name: "fix",
          prompt: `fix issue ${issue}`,
          toolkit: yield* IssueTools,
          maxTurns: 5,
        });
        const approval = yield* DurableDeferred.await(Approval);
        const published = yield* step(record, "publish");
        return [prepared, answer, approval, published].join(", ");
      }),
    ),
    Sleep.toLayer(
      Effect.fn(function* () {
        yield* step(record, "before");
        yield* DurableClock.sleep({
          name: "nap",
          duration: "3 seconds",
          inMemoryThreshold: 0,
        });
        return yield* step(record, "after");
      }),
    ),
  ).pipe(
    Layer.provide(
      IssueTools.toLayer({
        read_issue: ({ issue }) =>
          Effect.sync(() => {
            record("tool read_issue");
            return `text of issue ${issue}`;
          }),
        post_comment: () =>
          Effect.sync(() => {
            record("tool post_comment");
            return "posted";
          }),
      }),
    ),
  );

/** Calls both tools, then answers. Gives the same replies after every restart. */
export const fakeModelLayer = (record: Record, delay: number) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          const usedTools = prompt.content.some(({ role }) => role === "tool");
          record(`model request ${usedTools ? 2 : 1}`);
          const finish = {
            type: "finish",
            reason: usedTools ? "stop" : "tool-calls",
            usage: {
              inputTokens: {
                uncached: 1000,
                cacheRead: 500,
                cacheWrite: 0,
                total: 1500,
              },
              outputTokens: { total: 100, text: 100, reasoning: 0 },
            },
          } as const;
          if (usedTools)
            return [{ type: "text", text: "fixed" } as const, finish];
          return [
            {
              type: "tool-call",
              id: "call-1",
              name: "read_issue",
              params: { issue: 1 },
            } as const,
            {
              type: "tool-call",
              id: "call-2",
              name: "post_comment",
              params: { text: "working on it" },
            } as const,
            finish,
          ];
        }).pipe(Effect.delay(delay)),
      streamText: () => {
        throw new Error("the spike does not stream");
      },
    }),
  );
