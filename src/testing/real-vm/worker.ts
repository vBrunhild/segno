import { Effect } from "effect";
import { Activity } from "effect/workflow";
import { appendFileSync, existsSync } from "node:fs";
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

    appendFileSync(log, "stopped\n");
    return process.exit(1);
  });

const readFile = Effect.gen(function* () {
  const { restarted, run } = yield* startVm;
  if (!restarted) return yield* Effect.die("The start found no old disks");

  const { output } = yield* run("cat file");
  return { output, run };
});

runProcessWorker([
  implementWorkflow(SurviveStops, ({ log }) =>
    Activity.make({
      name: "survive-stops",
      success: SurviveStops.successSchema,
      execute: Effect.gen(function* () {
        if (!existsSync(log)) return yield* writeThenStopWorker(log);

        const afterWorkerStop = yield* Effect.gen(function* () {
          const { output, run } = yield* readFile;

          // The answer never comes, because the VM stops first.
          const stopped = yield* run("reboot -f; sleep 10").pipe(Effect.exit);
          if (stopped._tag === "Success")
            return yield* Effect.die("The VM still runs");

          return output;
        }).pipe(Effect.scoped);

        const { output: afterVmStop } = yield* readFile;

        return { afterWorkerStop, afterVmStop };
      }).pipe(Effect.scoped, Effect.orDie),
    }),
  ),
]);
