/** The workflows of spike 3. `record` writes to a log outside the database, so tests can count side effects. */
import { Effect, Layer, Schema } from "effect";
import {
  Activity,
  DurableClock,
  DurableDeferred,
  Workflow,
} from "effect/workflow";
import { AgentFailed, Agents } from "./engine.ts";

type Record = (event: string) => void;

export const AGENT_MODEL = { provider: "faux", modelId: "faux-1" };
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

/** Two steps, an agent, an approval and a cleanup. */
export const FixIssue = Workflow.make("FixIssue", {
  payload: { issue: Schema.Number },
  success: Schema.String,
  error: AgentFailed,
  idempotencyKey: ({ issue }) => String(issue),
});

/** Waits for an approval for at most one hour. */
export const ApproveInTime = Workflow.make("ApproveInTime", {
  payload: { issue: Schema.Number },
  success: Schema.String,
  idempotencyKey: ({ issue }) => String(issue),
});

/** Eight steps without a wait between them. */
export const ManySteps = Workflow.make("ManySteps", {
  payload: { issue: Schema.Number },
  success: Schema.String,
  idempotencyKey: ({ issue }) => String(issue),
});

/** Sleeps between two steps. */
export const Sleep = Workflow.make("Sleep", {
  payload: { issue: Schema.Number },
  success: Schema.String,
  idempotencyKey: ({ issue }) => String(issue),
});

export const workflowsLayer = (record: Record) =>
  Layer.mergeAll(
    FixIssue.toLayer(
      Effect.fn(function* ({ issue }) {
        yield* Workflow.addFinalizer(() =>
          Effect.asVoid(step(record, "cleanup")),
        );
        const prepared = yield* step(record, "prepare");
        const agents = yield* Agents;
        const answer = yield* agents.ask({
          name: "fix",
          conversation: "worker",
          agent: { model: AGENT_MODEL },
          prompt: `fix issue ${issue}`,
        });
        const approval = yield* DurableDeferred.await(Approval);
        const published = yield* step(record, "publish");
        return [prepared, answer, approval, published].join(", ");
      }),
    ),
    ApproveInTime.toLayer(
      Effect.fn(function* () {
        return yield* DurableDeferred.raceAll({
          name: "approval-or-timeout",
          success: Schema.String,
          error: Schema.Never,
          effects: [
            DurableDeferred.await(Approval),
            DurableClock.sleep({ name: "timeout", duration: "1 hour" }).pipe(
              Effect.as("timeout"),
            ),
          ],
        });
      }),
    ),
    ManySteps.toLayer(
      Effect.fn(function* () {
        for (let number = 1; number <= 8; number++)
          yield* step(record, `step-${number}`);
        return "done";
      }),
    ),
    Sleep.toLayer(
      Effect.fn(function* () {
        yield* step(record, "before");
        yield* DurableClock.sleep({
          name: "nap",
          duration: "1500 millis",
          inMemoryThreshold: 0,
        });
        return yield* step(record, "after");
      }),
    ),
  );
