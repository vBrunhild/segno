import { Effect, Schema } from "effect";
import { Activity } from "effect/workflow";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { runProcessWorker } from "../../process-worker.ts";
import { RunVms } from "../../vm/run-vms.ts";
import { implementWorkflow } from "../../workflow.ts";
import { SurviveStops } from "./workflow.ts";

const startVm = Effect.gen(function* () {
  const vms = yield* RunVms;
  const { guest, restarted } = yield* vms.start({
    name: "main",
    image: "test",
  });

  const run = (command: string) =>
    guest
      .runCommand({ command, directory: "/data", timeoutSeconds: 20 })
      .pipe(Effect.timeout("30 seconds"));

  return { guest, restarted, run };
});

const writeThenStopWorker = (log: string) =>
  Effect.gen(function* () {
    const { guest, restarted, run } = yield* startVm;
    if (restarted) return yield* Effect.die("The first start found old disks");

    yield* run("echo saved > file");
    yield* guest.sync();

    appendFileSync(log, "worker stopped\n");
    return process.exit(1);
  });

const stopVm = (log: string) =>
  Effect.gen(function* () {
    const { run } = yield* startVm;
    appendFileSync(log, "VM stopped\n");

    // The answer never comes, because the VM stops first.
    const answer = yield* run("reboot -f; sleep 10").pipe(Effect.exit);
    if (answer._tag === "Success")
      return yield* Effect.die("The VM still runs");

    // The worker stops with its VM.
    return yield* Effect.never;
  });

const readSavedFile = Effect.gen(function* () {
  const { restarted, run } = yield* startVm;
  if (!restarted) return yield* Effect.die("The start found no old disks");

  const { output } = yield* run("cat file");
  return output;
});

const linesOf = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

runProcessWorker([
  implementWorkflow(SurviveStops, ({ log }) =>
    Effect.gen(function* () {
      const afterWorkerStop = yield* Activity.make({
        name: "survive-stops/worker-stop",
        success: Schema.String,
        execute: Effect.suspend(() =>
          linesOf(log).length === 0 ? writeThenStopWorker(log) : readSavedFile,
        ).pipe(Effect.scoped, Effect.orDie),
      });

      const afterVmStop = yield* Activity.make({
        name: "survive-stops/vm-stop",
        success: Schema.String,
        execute: Effect.suspend(() =>
          linesOf(log).length === 1 ? stopVm(log) : readSavedFile,
        ).pipe(Effect.scoped, Effect.orDie),
      });

      return { afterWorkerStop, afterVmStop };
    }),
  ),
]);
