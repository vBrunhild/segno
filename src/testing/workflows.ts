/** Workflows for the tests of the workers. They write what happens to the file `log`. */
import { Schema } from "effect";
import { Workflow } from "effect/workflow";
import { existsSync, readFileSync } from "node:fs";
import { AskError } from "../agent/agent.ts";
import { ProcessWorkerId } from "../process-worker-service.ts";

const input = {
  log: Schema.String,

  /** Stops one worker of the run at one of its writes. */
  kill: Schema.optionalKey(
    Schema.Struct({
      worker: Schema.Finite,
      write: Schema.Finite,
      when: Schema.Literals(["before", "after"]),
    }),
  ),

  /** Stops the first worker of `UseAgent` that reaches this point. */
  crash: Schema.optionalKey(
    Schema.Literals(["request", "read", "send", "put"]),
  ),
};

const idempotencyKey = ({ log }: { readonly log: string }) => log;

export const TestInput = Schema.Struct(input);
export type TestInput = typeof TestInput.Type;

/** The lines of the file `log`. */
export const readLog = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

/** Runs steps at the same time, waits for an approval and runs one more step. */
export const Approve = Workflow.make("Approve", {
  payload: input,
  success: Schema.Struct({ total: Schema.Finite }),
  idempotencyKey,
});

/** Writes a log and fails one step, then waits for an approval while a slow step runs. */
export const ApproveBesideStep = Workflow.make("ApproveBesideStep", {
  payload: input,
  idempotencyKey,
});

/** Its step stops the worker each time. */
export const Crash = Workflow.make("Crash", { payload: input, idempotencyKey });

/** As `Crash`, but its step first starts a command in its own process group. */
export const Background = Workflow.make("Background", {
  payload: input,
  idempotencyKey,
});

/** Saves a step before each of seven crashes. */
export const Progress = Workflow.make("Progress", {
  payload: input,
  idempotencyKey,
});

/** Its first worker stops while the VM runs. */
export const UseVm = Workflow.make("UseVm", {
  payload: input,
  success: Schema.Struct({ restarted: Schema.Boolean, output: Schema.String }),
  idempotencyKey,
});

/** Its first worker waits until its VM stops. */
export const LoseVm = Workflow.make("LoseVm", {
  payload: input,
  success: Schema.Struct({ restarted: Schema.Boolean }),
  idempotencyKey,
});

/** Its agent runs one command that has no end, then answers with the result. */
export const UseBash = Workflow.make("UseBash", {
  payload: input,
  success: Schema.Struct({ isFailure: Schema.Boolean, result: Schema.Json }),
  error: AskError,
  idempotencyKey,
});

/** As `UseBash`, but the command ends, and an approval can come while the agent works. */
export const ApproveBesideAgent = Workflow.make("ApproveBesideAgent", {
  payload: input,
  success: Schema.Struct({ isFailure: Schema.Boolean, result: Schema.Json }),
  error: AskError,
  idempotencyKey,
});

/** Its agent calls `read`, `send` and `put`, then answers with the result of `send`. */
export const UseAgent = Workflow.make("UseAgent", {
  payload: input,
  success: Schema.Struct({ isFailure: Schema.Boolean, result: Schema.String }),
  error: AskError,
  idempotencyKey,
});

/** Asks for a model, but sends no request to it. */
export const ShowModel = Workflow.make("ShowModel", {
  payload: input,
  success: Schema.Struct({ worker: ProcessWorkerId }),
  idempotencyKey,
});

/** Waits three seconds without a process. */
export const Sleep = Workflow.make("Sleep", { payload: input, idempotencyKey });

/** Waits for two approvals that have the same name by mistake. */
export const ApproveTwice = Workflow.make("ApproveTwice", {
  payload: input,
  idempotencyKey,
});

export const Fail = Workflow.make("Fail", {
  payload: input,
  error: Schema.String,
  idempotencyKey,
});
