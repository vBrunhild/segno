/** The worker program of the tests. */
import { Config, Effect, Layer, Schema } from "effect";
import { MessageStorage } from "effect/cluster";
import { SqlClient } from "effect/sql";
import { Activity, Workflow } from "effect/workflow";
import { appendFileSync } from "node:fs";
import { messageStorageLayer } from "../engine.ts";
import { runProcessWorker } from "../process-worker.ts";
import { RunVms } from "../vm/run-vms.ts";
import { implementWorkflow, waitForApproval } from "../workflow.ts";
import {
  Approve,
  Background,
  Crash,
  Fail,
  Progress,
  readLog,
  TestInput,
  UseVm,
} from "./workflows.ts";

const write = (log: string, line: string) => appendFileSync(log, `${line}\n`);

const step = (log: string, name: string, value: number) =>
  Activity.make({
    name,
    success: Schema.Finite,
    execute: Effect.gen(function* () {
      write(log, `ran ${name}`);
      yield* Effect.sleep("5 millis");

      return value;
    }),
  });

const crash = Activity.make({
  name: "crash",
  execute: Effect.sync(() => process.exit(1)),
});

/** Numbers the writes of this worker, logs them and stops the worker at the chosen one. */
const observedStorageLayer = Layer.effect(
  MessageStorage.MessageStorage,
  Effect.gen(function* () {
    const storage = yield* MessageStorage.MessageStorage;
    const sql = yield* SqlClient.SqlClient;
    const runId = yield* Config.String("SEGNO_RUN_ID");

    const [row] = yield* sql`SELECT input FROM runs WHERE id = ${runId}`;
    const { log, kill } = yield* Schema.decodeUnknownEffect(TestInput)(
      row?.["input"],
    );

    write(log, "worker");
    const worker = readLog(log).filter((line) => line === "worker").length;
    const stepNames = new Map<string, string>();
    let writes = 0;

    const killAt = (number: number, when: "before" | "after") => {
      if (kill?.worker !== worker) return;
      if (kill.write !== number || kill.when !== when) return;

      write(log, "killed");
      process.exit(1);
    };

    const around = <A, E, R>(effect: Effect.Effect<A, E, R>, saves?: string) =>
      Effect.suspend(() => {
        const number = ++writes;
        write(log, `write ${worker}`);
        killAt(number, "before");

        return Effect.tap(effect, () =>
          Effect.sync(() => {
            if (saves !== undefined) write(log, `saved ${saves}`);
            killAt(number, "after");
          }),
        );
      });

    return MessageStorage.MessageStorage.of({
      ...storage,
      saveRequest: (message) =>
        around(storage.saveRequest(message)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              const { tag, payload, requestId } = message.envelope;
              if (tag !== "activity") return;

              const id =
                result._tag === "Duplicate" ? result.originalId : requestId;
              stepNames.set(String(id), (payload as { name: string }).name);
            }),
          ),
        ),
      saveEnvelope: (message) => around(storage.saveEnvelope(message)),
      saveReply: (reply) =>
        around(
          storage.saveReply(reply),
          stepNames.get(String(reply.reply.requestId)),
        ),
      clearReplies: (requestId, options) =>
        around(storage.clearReplies(requestId, options)),
    });
  }).pipe(Effect.orDie),
).pipe(Layer.provide(messageStorageLayer));

runProcessWorker(
  [
    implementWorkflow(Approve, ({ log }) =>
      Effect.gen(function* () {
        yield* Workflow.addFinalizer(() =>
          Effect.sync(() => write(log, "cleaned")),
        );

        const parts = yield* Effect.all(
          [step(log, "a", 1), step(log, "b", 2), step(log, "c", 3)],
          { concurrency: "unbounded" },
        );

        yield* waitForApproval("merge");
        const last = yield* step(log, "d", 4);

        return { total: parts[0] + parts[1] + parts[2] + last };
      }),
    ),

    implementWorkflow(Crash, () => crash),

    implementWorkflow(Background, ({ log }) =>
      Activity.make({
        name: "background",
        execute: Effect.sync(() => {
          Bun.spawn([
            "setsid",
            "sh",
            "-c",
            'while true; do echo alive >> "$0"; sleep 0.02; done',
            log,
          ]);
          Bun.sleepSync(200);
          process.exit(1);
        }),
      }),
    ),

    implementWorkflow(Progress, ({ log }) =>
      Effect.gen(function* () {
        for (let i = 1; i <= 7; i++) {
          yield* step(log, `saved-${i}`, i);

          yield* Activity.make({
            name: `crash-${i}`,
            execute: Effect.sync(() => {
              if (readLog(log).includes(`crashed ${i}`)) return;

              write(log, `crashed ${i}`);
              process.exit(1);
            }),
          });
        }
      }),
    ),

    implementWorkflow(UseVm, ({ log }) =>
      Activity.make({
        name: "use-vm",
        success: UseVm.successSchema,
        execute: Effect.gen(function* () {
          const vms = yield* RunVms;
          const { guest, restarted } = yield* vms.start({
            name: "main",
            image: "test",
          });

          if (!readLog(log).includes("stopped")) {
            write(log, "stopped");
            process.exit(1);
          }

          const { output } = yield* guest.runCommand({
            command: "echo hello",
            directory: "/",
            timeoutSeconds: 5,
          });

          return { restarted, output };
        }).pipe(Effect.scoped, Effect.orDie),
      }),
    ),

    implementWorkflow(Fail, () => Effect.fail("the checks failed")),
  ],
  { storage: observedStorageLayer },
);
