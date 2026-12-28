/** The program of the bundles of the tests. */
import { Config, Effect, Layer, Schema } from "effect";
import { MessageStorage, type Reply } from "effect/cluster";
import { SqlClient } from "effect/sql";
import { Workflow } from "effect/workflow";
import { messageStorageLayer } from "../engine.ts";
import { runBundle } from "../bundle-program.ts";
import { readLog, TestInput, workflows, write } from "./workflows.ts";

/** The engine also saves a temporary `Suspended` for a step that the workflow did not reach yet. */
const hasResult = (reply: Reply.Reply<any>) =>
  reply._tag === "WithExit" &&
  reply.exit._tag === "Success" &&
  Workflow.isResult(reply.exit.value) &&
  reply.exit.value._tag === "Complete";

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
          hasResult(reply.reply)
            ? stepNames.get(String(reply.reply.requestId))
            : undefined,
        ),
      clearReplies: (requestId, options) =>
        around(storage.clearReplies(requestId, options)),
    });
  }).pipe(Effect.orDie),
).pipe(Layer.provide(messageStorageLayer));

export const runTestWorkflow = (name: string, builtWith = Bun.version) =>
  runBundle(
    workflows.find((workflow) => workflow.name === name),
    { repository: "tests", builtWith, storage: observedStorageLayer },
  );
