import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Layer, Redacted, References, Schedule } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiKeyChoice,
  CostLimit,
  KeyName,
  RequestId,
  type Run,
  RunId,
} from "../api.ts";
import type { SavedApiKeys } from "./api-keys.ts";
import { testBundle } from "../testing/bundles.ts";
import { connect } from "../client.ts";
import { startGuestProgram } from "../testing/guest.ts";
import { startPostgres } from "../testing/postgres.ts";
import { startFakeVmd } from "../testing/vmd.ts";
import type { VmSettings } from "../vm/settings.ts";
import { ImageId, VmId } from "../vm/vmd.ts";
import { readLog, type TestInput } from "../testing/workflows.ts";
import { apiLayer } from "./server.ts";
import { processWorkersLayer } from "./process-workers.ts";

const TOKEN = "a-token-for-the-tests";

const TEST_IMAGE = ImageId.make(`sha256:${"a".repeat(64)}`);

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let logs: string;
beforeAll(async () => {
  postgres = await startPostgres();
  logs = await mkdtemp(join(tmpdir(), "segno-logs-"));
});
afterAll(async () => {
  await postgres.stop();
  await rm(logs, { recursive: true, force: true });
});

/** Runs a test against a server that starts workers. */
async function withProcessWorkers<A, E>(
  body: Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
  options: {
    readonly vms?: VmSettings;
    readonly apiKeys?: () => SavedApiKeys;
    readonly costLimit?: CostLimit;
    readonly maxActiveRuns?: number;
  } = {},
): Promise<A> {
  const {
    vms = { socket: "/nonexistent" },
    apiKeys = () => ({}),
    costLimit = CostLimit.make(5),
    maxActiveRuns = 8,
  } = options;

  const { url } = await postgres.createDatabase();
  const databaseUrl = Redacted.make(url);
  const readApiKeys = Effect.sync(apiKeys);

  const layer = processWorkersLayer({
    databaseUrl,
    maxActiveRuns,
    vms,
    readApiKeys,
  }).pipe(
    Layer.provideMerge(
      apiLayer({
        token: Redacted.make(TOKEN),
        defaultCostLimit: costLimit,
        readApiKeys,
      }),
    ),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: databaseUrl })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")),
  );

  return Effect.runPromise(Effect.provide(body, layer));
}

const submit = Effect.fn("submit")(function* (
  workflow: string,
  options: Pick<TestInput, "kill" | "crash"> & {
    readonly builtWith?: string;
    readonly apiKeys?: ApiKeyChoice;
  } = {},
) {
  const { builtWith, apiKeys = {}, ...input } = options;
  const client = yield* connect(TOKEN);
  const { name } = yield* client.workflows.deploy({
    payload: { code: testBundle(workflow, builtWith) },
  });
  const log = join(logs, crypto.randomUUID());

  const { run } = yield* client.runs.submit({
    payload: {
      requestId: RequestId.make(crypto.randomUUID()),
      workflow: name,
      source: "test",
      input: { log, ...input },
      again: false,
      apiKeys,
    },
  });

  return { id: run.id, log };
});

const waitFor = Effect.fn("waitFor")(function* (
  id: RunId,
  ...statuses: ReadonlyArray<Run["status"]>
) {
  const client = yield* connect(TOKEN);

  return yield* client.runs.get({ params: { id } }).pipe(
    Effect.repeat({
      until: (run) => statuses.includes(run.status),
      schedule: Schedule.spaced("20 millis"),
    }),
    Effect.timeout("40 seconds"),
  );
});

const ended = ["succeeded", "failed", "cancelled"] as const;

const approve = Effect.fn("approve")(function* (id: RunId) {
  const client = yield* connect(TOKEN);
  yield* client.runs.approve({
    params: { id },
    payload: { approval: "merge" },
  });
});

const eventsOf = Effect.fn("eventsOf")(function* (id: RunId, after?: number) {
  const client = yield* connect(TOKEN);
  const saved = yield* client.runs.events({
    params: { id },
    query: after === undefined ? {} : { after },
  });

  expect(saved.map(({ number }) => number)).toEqual(
    saved.map((_, index) => (after ?? 0) + index + 1),
  );
  return saved.map(({ event }) => event);
});

const conversationOf = Effect.fn("conversationOf")(function* (
  id: RunId,
  agent = "sender",
) {
  const client = yield* connect(TOKEN);

  return yield* client.runs.conversation({
    params: { id },
    query: { agent, ask: "work" },
  });
});

const resultOfTool = (tool: string, value: string) => ({
  _tag: "ToolCall",
  tool,
  params: {},
  result: { isFailure: false, value },
});

const FIRST_TURN = {
  turn: 1,
  parts: [
    resultOfTool("read", "read"),
    resultOfTool("send", "sent"),
    resultOfTool("put", "put"),
  ],
};

const count = (lines: ReadonlyArray<string>, line: string) =>
  lines.filter((other) => other === line).length;

function expectNoRepeatedSteps(lines: ReadonlyArray<string>) {
  for (const name of ["a", "b", "c", "d"]) {
    expect(lines).toContain(`ran ${name}`);

    // A stop can fall between the save and its log line, so the line can be missing.
    const saved = lines.indexOf(`saved ${name}`);
    if (saved === -1) continue;

    expect(lines.slice(saved)).not.toContain(`ran ${name}`);
  }
}

const DAMAGED = "The saved code of this run is missing or damaged";

test(
  "a run does not continue on damaged code",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { id } = yield* submit("Approve");
        yield* waitFor(id, "suspended");

        yield* sql`UPDATE bundles SET code = 'process.exit(0)'`;
        yield* approve(id);

        const run = yield* waitFor(id, ...ended);
        expect(run).toMatchObject({ status: "failed", failure: DAMAGED });
        const tags = (yield* eventsOf(id)).map(({ _tag }) => _tag);
        expect(tags.filter((tag) => tag === "WorkerStarted")).toHaveLength(1);
      }),
    ),
  20_000,
);

test("a run without a version starts no worker", () =>
  withProcessWorkers(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = RunId.make(crypto.randomUUID());
      yield* sql`
        INSERT INTO runs (id, workflow, work_key, attempt, status, input, cost_limit)
        VALUES (${id}, 'Approve', 'old', 1, 'queued', '{}', 5)
      `;

      yield* waitFor(id, ...ended);

      expect(yield* eventsOf(id)).toEqual([
        { _tag: "Ended", status: "failed", failure: DAMAGED },
      ]);
    }),
  ));

test(
  "a run shows that another version of Bun built its code",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Sleep", { builtWith: "1.0.0" });

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        expect((yield* eventsOf(id)).slice(0, 2)).toEqual([
          { _tag: "WorkerStarted" },
          {
            _tag: "LogWritten",
            level: "WARN",
            message: `Built with Bun 1.0.0, runs with Bun ${Bun.version}`,
            annotations: {},
          },
        ]);
      }),
    ),
  20_000,
);

test(
  "a run waits without a worker and continues after the approval",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("Approve");

        yield* waitFor(id, "suspended");
        yield* Effect.sleep("1 second");

        expect(count(readLog(log), "worker")).toBe(1);
        expect(readLog(log)).not.toContain("cleaned");

        const client = yield* connect(TOKEN);
        const pendingApprovals = client.runs
          .get({ params: { id } })
          .pipe(Effect.map((run) => run.pendingApprovals));
        expect(yield* pendingApprovals).toEqual(["merge"]);

        yield* approve(id);
        expect(yield* pendingApprovals).toEqual([]);
        const run = yield* waitFor(id, ...ended);

        expect(run).toMatchObject({
          status: "succeeded",
          result: { total: 10 },
          failure: null,
        });
        expect(count(readLog(log), "worker")).toBe(2);
        expect(count(readLog(log), "cleaned")).toBe(1);
        expect(readLog(log)).toContain("saved d");
        expectNoRepeatedSteps(readLog(log));
      }),
    ),
  20_000,
);

test(
  "a run does not continue while another worker has its lock",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { id, log } = yield* submit("Approve");
        yield* waitFor(id, "suspended");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const other = yield* sql.reserve;
            const lock = [`segno/run/${id}`];

            yield* other.execute(
              "SELECT pg_advisory_lock(hashtextextended($1, 0))",
              lock,
              undefined,
            );
            yield* approve(id);
            yield* Effect.sleep("2 seconds");

            expect(count(readLog(log), "worker")).toBe(1);

            yield* other.execute(
              "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
              lock,
              undefined,
            );
          }),
        );

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
      }),
    ),
  20_000,
);

test(
  "a run survives a stop before and after each write",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const complete = Effect.fn(function* (
          options?: Pick<TestInput, "kill">,
        ) {
          const { id, log } = yield* submit("Approve", options);
          yield* waitFor(id, "suspended");
          yield* approve(id);
          const run = yield* waitFor(id, ...ended);

          return { run, lines: readLog(log) };
        });

        const { lines } = yield* complete();
        const kills = [1, 2].flatMap((worker) =>
          Array.from({ length: count(lines, `write ${worker}`) }, (_, i) => [
            { worker, write: i + 1, when: "before" as const },
            { worker, write: i + 1, when: "after" as const },
          ]).flat(),
        );
        expect(kills.length).toBeGreaterThan(20);

        const results = yield* Effect.forEach(
          kills,
          (kill) => complete({ kill }),
          {
            concurrency: 8,
          },
        );

        for (const { run, lines } of results) {
          expect(run).toMatchObject({
            status: "succeeded",
            result: { total: 10 },
          });
          expectNoRepeatedSteps(lines);
        }

        // The number of writes varies a little, so the last writes are not always reached.
        const killed = results.filter(({ lines }) => lines.includes("killed"));
        expect(killed.length).toBeGreaterThan(kills.length * 0.8);
      }),
    ),
  120_000,
);

test(
  "a run continues after the database rejected its results for a short time",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE FUNCTION reject_for_a_short_time() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF clock_timestamp() < (SELECT ends_at FROM rejection) THEN
              RAISE EXCEPTION 'rejected by the test';
            END IF;
            RETURN NEW;
          END $$
        `;
        yield* sql`CREATE TABLE rejection AS SELECT now() + interval '4 seconds' AS ends_at`;
        yield* sql`
          CREATE TRIGGER reject BEFORE INSERT ON runs_v1_replies
          FOR EACH ROW EXECUTE FUNCTION reject_for_a_short_time()
        `;

        const { id, log } = yield* submit("Approve");
        yield* waitFor(id, "suspended");
        yield* approve(id);

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        for (const name of ["a", "b", "c", "d"])
          expect(count(readLog(log), `ran ${name}`)).toBe(1);
      }),
    ),
  60_000,
);

test(
  "an approval that arrives while the worker exits is not lost",
  () =>
    withProcessWorkers(
      Effect.forEach(
        Array.from({ length: 24 }, (_, i) => i * 8),
        (delay) =>
          Effect.gen(function* () {
            const { id } = yield* submit("Approve");

            yield* approve(id).pipe(
              Effect.delay(delay),
              Effect.retry({
                while: (error) => error._tag === "ApprovalNotFound",
                schedule: Schedule.spaced("5 millis"),
              }),
            );

            expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
          }),
        { concurrency: 6 },
      ),
    ),
  60_000,
);

test(
  "cancel stops a waiting run and runs its finalizers",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);
        const { id, log } = yield* submit("Approve");
        yield* waitFor(id, "suspended");

        yield* client.runs.cancel({ params: { id } });

        const run = yield* waitFor(id, ...ended);
        expect(run.status).toBe("cancelled");
        expect(run.failure).toBe("The run was cancelled");
        expect(run.pendingApprovals).toEqual([]);
        expect(run.endedAt).not.toBeNull();
        expect(count(readLog(log), "cleaned")).toBe(1);
        expect(readLog(log)).not.toContain("ran d");

        const error = yield* Effect.flip(
          client.runs.cancel({ params: { id } }),
        );
        expect(error._tag).toBe("RunEnded");
      }),
    ),
  20_000,
);

test(
  "cancel stops a run that has not started",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);
        const { id } = yield* submit("Approve");

        yield* client.runs.cancel({ params: { id } });

        expect((yield* waitFor(id, ...ended)).status).toBe("cancelled");
      }),
    ),
  20_000,
);

test(
  "an approval that the run did not ask for is rejected",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);
        const { id } = yield* submit("Approve");
        yield* waitFor(id, "suspended");

        const error = yield* Effect.flip(
          client.runs.approve({
            params: { id },
            payload: { approval: "mrege" },
          }),
        );
        expect(error._tag).toBe("ApprovalNotFound");
      }),
    ),
  20_000,
);

test(
  "a failed run shows the reason",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Fail");
        const run = yield* waitFor(id, ...ended);

        expect(run.status).toBe("failed");
        expect(run.failure).toContain("the checks failed");
      }),
    ),
  20_000,
);

test(
  "a run fails after five crashes without a saved step",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("Crash");
        const run = yield* waitFor(id, ...ended);

        expect(run.status).toBe("failed");
        expect(run.failure).toContain("crashed 5 times");
        expect(count(readLog(log), "worker")).toBe(5);
      }),
    ),
  20_000,
);

test(
  "crashes between saved steps do not fail a run",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("Progress");

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        expect(count(readLog(log), "worker")).toBe(8);
      }),
    ),
  30_000,
);

test(
  "the commands of a worker stop with the worker",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("Background");
        yield* waitFor(id, "failed");

        const lines = readLog(log);
        expect(lines).toContain("alive");

        yield* Effect.sleep("300 millis");
        expect(readLog(log)).toEqual(lines);
      }),
    ),
  20_000,
);

/** Runs a test against a server whose workers can start VMs. */
async function withVms<A, E>(
  body: (
    vmd: ReturnType<typeof startFakeVmd>,
  ) => Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
) {
  const directory = await mkdtemp(join(tmpdir(), "vm-"));
  const program = startGuestProgram(directory);
  const vmd = startFakeVmd({
    directory,
    guestSocket: program.socket,
    images: { test: TEST_IMAGE },
  });

  try {
    await withProcessWorkers(body(vmd), {
      vms: { socket: vmd.socket },
    });
  } finally {
    vmd.close();
    await program.stop();
    await rm(directory, { recursive: true });
  }
}

test(
  "the next worker starts the VM of a stopped worker again",
  () =>
    withVms((vmd) =>
      Effect.gen(function* () {
        const { id } = yield* submit("UseVm");

        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          result: { restarted: true, output: "hello\n" },
        });
        expect(vmd.requests[1]).toEqual({
          request: "start",
          image: TEST_IMAGE,
          vm: VmId.make(`${id}-main`),
        });
      }),
    ),
  20_000,
);

test(
  "a worker stops with its VM, and the next one starts the VM again",
  () =>
    withVms((vmd) =>
      Effect.gen(function* () {
        const { id, log } = yield* submit("LoseVm");
        yield* Effect.sync(() => readLog(log)).pipe(
          Effect.repeat({
            until: (lines) => lines.includes("started"),
            schedule: Schedule.spaced("20 millis"),
          }),
        );

        const stopVm = vmd.running.get(`${id}-main`);
        expect(stopVm).toBeDefined();
        stopVm?.();

        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          result: { restarted: true },
        });
        expect(count(readLog(log), "worker")).toBe(2);
      }),
    ),
  20_000,
);

test(
  "a command that ran in a lost VM does not run again",
  () =>
    withVms((vmd) =>
      Effect.gen(function* () {
        const { id, log } = yield* submit("UseBash");
        yield* Effect.sync(() => readLog(log)).pipe(
          Effect.repeat({
            until: (lines) => lines.includes("ran bash"),
            schedule: Schedule.spaced("20 millis"),
          }),
        );

        const stopVm = vmd.running.get(`${id}-main`);
        expect(stopVm).toBeDefined();
        stopVm?.();

        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          result: {
            isFailure: true,
            result: [
              "This tool was interrupted and may have run. Check its effect before you call it again.",
              "The VM restarted. Programs that ran in the background are gone.",
            ].join("\n\n"),
          },
        });

        const lines = readLog(log);
        expect(count(lines, "worker")).toBe(2);
        expect(count(lines, "ran bash")).toBe(1);
      }),
    ),
  20_000,
);

test.each(["ran request", "ran bash"])(
  "an approval during a step of an agent does not run the step again: %s",
  (step) =>
    withVms(() =>
      Effect.gen(function* () {
        const { id, log } = yield* submit("ApproveBesideAgent");
        yield* Effect.sync(() => readLog(log)).pipe(
          Effect.repeat({
            until: (lines) => lines.includes(step),
            schedule: Schedule.spaced("20 millis"),
          }),
        );
        yield* approve(id);

        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          result: {
            isFailure: false,
            result: { exitCode: 0, output: "done\n", omittedBytes: 0 },
          },
        });

        const lines = readLog(log);
        expect(count(lines, "worker")).toBe(1);
        expect(count(lines, "body")).toBe(2);
        expect(count(lines, "ran request")).toBe(1);
        expect(count(lines, "ran bash")).toBe(1);
      }),
    ),
  20_000,
);

test("a workflow can use the models and the ID of its worker", async () => {
  const results = await withProcessWorkers(
    Effect.gen(function* () {
      const runs = [yield* submit("ShowModel"), yield* submit("ShowModel")];

      return yield* Effect.forEach(runs, ({ id }) => waitFor(id, ...ended));
    }),
    {
      apiKeys: () => ({ radius: { default: "key" } }),
    },
  );

  expect(results.map(({ status }) => status)).toEqual([
    "succeeded",
    "succeeded",
  ]);
  expect(results[0]?.result).not.toEqual(results[1]?.result);
}, 20_000);

const WORK = KeyName.make("work");
const HOME = KeyName.make("home");

test("a worker gets only the key that its run chose", async () => {
  const [work, usual] = await withProcessWorkers(
    Effect.gen(function* () {
      const runs = [
        yield* submit("ShowKeys", { apiKeys: { radius: WORK } }),
        yield* submit("ShowKeys"),
      ];

      return yield* Effect.forEach(runs, ({ id }) => waitFor(id, ...ended));
    }),
    { apiKeys: () => ({ radius: { default: "key-1", work: "key-2" } }) },
  );

  expect(work).toMatchObject({
    apiKeys: { radius: "work" },
    result: ["SEGNO_RADIUS_API_KEY=key-2"],
  });
  expect(usual).toMatchObject({
    apiKeys: {},
    result: ["SEGNO_RADIUS_API_KEY=key-1"],
  });
}, 20_000);

test("a run without a choice does not use a key with another name", async () => {
  const run = await withProcessWorkers(
    Effect.gen(function* () {
      const { id } = yield* submit("ShowKeys");

      return yield* waitFor(id, ...ended);
    }),
    { apiKeys: () => ({ radius: { work: "key" } }) },
  );

  expect(run.result).toEqual([]);
}, 20_000);

test("a child run uses the keys of its parent", async () => {
  const run = await withProcessWorkers(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      yield* client.workflows.deploy({
        payload: { code: testBundle("ShowKeys") },
      });
      const { id } = yield* submit("ShowKeysOfChild", {
        apiKeys: { radius: WORK },
      });

      return yield* waitFor(id, ...ended);
    }),
    { apiKeys: () => ({ radius: { default: "key-1", work: "key-2" } }) },
  );

  expect(run.result).toMatchObject({
    result: ["SEGNO_RADIUS_API_KEY=key-2"],
  });
}, 20_000);

test("a new key needs no restart of the server", async () => {
  let radius: Record<string, string> = { work: "key-1" };

  const result = await withProcessWorkers(
    Effect.gen(function* () {
      const early = yield* Effect.flip(
        submit("ShowKeys", { apiKeys: { radius: HOME } }),
      );
      expect(early).toMatchObject({
        _tag: "UnknownApiKey",
        provider: "radius",
        key: "home",
        saved: ["work"],
      });

      radius = { ...radius, home: "key-2" };
      const { id } = yield* submit("ShowKeys", { apiKeys: { radius: HOME } });

      return (yield* waitFor(id, ...ended)).result;
    }),
    { apiKeys: () => ({ radius }) },
  );

  expect(result).toEqual(["SEGNO_RADIUS_API_KEY=key-2"]);
}, 20_000);

test("a worker does not read the .env file of the server", async () => {
  const directory = await mkdtemp(join(tmpdir(), "server-"));
  await writeFile(join(directory, ".env"), "SEGNO_RADIUS_API_KEY=key");
  const previous = process.cwd();
  process.chdir(directory);

  try {
    const run = await withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("ShowModel");

        return yield* waitFor(id, ...ended);
      }),
    );

    expect(run.status).toBe("failed");
    expect(run.failure).toContain("no API key for radius");
  } finally {
    process.chdir(previous);
    await rm(directory, { recursive: true });
  }
}, 20_000);

const INTERRUPTED = {
  isFailure: true,
  result:
    "This tool was interrupted and may have run. Check its effect before you call it again.",
};
const SENT = { isFailure: false, result: "sent" };

const useAgent = Effect.fn("useAgent")(function* (
  options?: Pick<TestInput, "kill" | "crash">,
) {
  const { id, log } = yield* submit("UseAgent", options);
  const run = yield* waitFor(id, ...ended);

  return { run, lines: readLog(log) };
});

test.each([
  { crash: "request", result: SENT, requests: 3, reads: 1, puts: 1 },
  { crash: "read", result: SENT, requests: 2, reads: 2, puts: 1 },
  { crash: "send", result: INTERRUPTED, requests: 2, reads: 1, puts: 1 },
  { crash: "put", result: SENT, requests: 2, reads: 1, puts: 2 },
] as const)(
  "an agent continues after a stop during: $crash",
  ({ crash, result, requests, reads, puts }) =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { run, lines } = yield* useAgent({ crash });

        expect(run).toMatchObject({
          status: "succeeded",
          result,
          cost: 0.75,
          isCostComplete: crash !== "request",
        });
        expect(count(lines, "worker")).toBe(2);
        expect(count(lines, "ran read")).toBe(reads);
        expect(count(lines, "ran send")).toBe(1);
        expect(count(lines, "ran put")).toBe(puts);

        const sent = lines.filter((line) => line.startsWith("request "));
        expect(sent).toHaveLength(requests);
        expect(new Set(sent.map((line) => line.split(" ")[2])).size).toBe(1);
      }),
    ),
  20_000,
);

test(
  "an agent survives a stop before and after each write",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { lines } = yield* useAgent();
        const kills = Array.from(
          { length: count(lines, "write 1") },
          (_, i) => [
            { worker: 1, write: i + 1, when: "before" as const },
            { worker: 1, write: i + 1, when: "after" as const },
          ],
        ).flat();
        expect(kills.length).toBeGreaterThan(20);

        const results = yield* Effect.forEach(
          kills,
          (kill) => useAgent({ kill }),
          { concurrency: 8 },
        );

        const step = "agent/sender/work";
        for (const { run, lines } of results) {
          expect(run.status).toBe("succeeded");

          // A stop between the start of the step and the tool also gives `INTERRUPTED`.
          const sends = count(lines, "ran send");
          expect(sends).toBeLessThanOrEqual(1);
          expect([SENT, INTERRUPTED]).toContainEqual(run.result as typeof SENT);
          if (sends === 0) expect(run.result).toEqual(INTERRUPTED);

          for (const [saved, ran] of [
            [`${step}/1/request`, "request 1"],
            [`${step}/1/tool/0`, "ran read"],
            [`${step}/1/tool/1`, "ran send"],
            [`${step}/1/tool/2`, "ran put"],
            [`${step}/2/request`, "request 2"],
          ] as const) {
            const at = lines.indexOf(`saved ${saved}`);
            if (at === -1) continue;

            const later = lines
              .slice(at)
              .filter((line) => line.startsWith(ran));
            expect(later).toEqual([]);
          }
        }

        // Without these lines, the loop above checks nothing.
        const logged = results.filter(({ lines }) =>
          lines.includes(`saved ${step}/1/tool/1`),
        );
        expect(logged.length).toBeGreaterThan(kills.length * 0.8);

        const killed = results.filter(({ lines }) => lines.includes("killed"));
        expect(killed.length).toBeGreaterThan(kills.length * 0.8);
      }),
    ),
  120_000,
);

test(
  "a saved reply has its model, tokens and cost",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { run } = yield* useAgent();
        expect(run).toMatchObject({ cost: 0.75, isCostComplete: true });

        const rows = yield* sql`
          SELECT r.payload::json #> '{value,exit,value}' AS reply FROM runs_v1_replies r
          JOIN runs_v1_messages m ON m.request_id = r.request_id
          WHERE m.entity_id = ${run.id}
            AND m.payload::json->>'name' = 'agent/sender/work/1/request'
        `;
        expect(rows).toMatchObject([
          {
            reply: {
              model: "radius/model-a",
              usage: { inputTokens: { cacheRead: 30, cacheWrite: 20 } },
              cost: 0.25,
            },
          },
        ]);
      }),
    ),
  20_000,
);

test(
  "the events of a run show its workers, steps and approvals",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Approve");
        yield* waitFor(id, "suspended");
        const before = yield* eventsOf(id);
        yield* approve(id);
        yield* waitFor(id, ...ended);

        const beside = before.slice(1, 7).map((event) => JSON.stringify(event));
        expect(before[0]).toEqual({ _tag: "WorkerStarted" });
        for (const step of ["a", "b", "c"]) {
          const started = JSON.stringify({ _tag: "StepStarted", step });
          const ended = { _tag: "StepEnded", step, failure: null };

          expect(beside).toContain(started);
          expect(beside).toContain(JSON.stringify(ended));
        }
        expect(before.slice(7)).toEqual([
          { _tag: "ApprovalRequested", approval: "merge" },
          { _tag: "Suspended" },
        ]);

        expect(yield* eventsOf(id, before.length)).toEqual([
          { _tag: "ApprovalGiven", approval: "merge" },
          { _tag: "WorkerStarted" },
          { _tag: "StepStarted", step: "d" },
          { _tag: "StepEnded", step: "d", failure: null },
          { _tag: "Ended", status: "succeeded", failure: null },
        ]);
      }),
    ),
  20_000,
);

test(
  "an approval during a step of the workflow does not run the step again",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("ApproveBesideStep");
        yield* eventsOf(id).pipe(
          Effect.repeat({
            until: (events) =>
              events.some(({ _tag }) => _tag === "ApprovalRequested"),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
        yield* approve(id);

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        expect(count(readLog(log), "ran slow")).toBe(1);

        const events = yield* eventsOf(id);
        const steps = events.filter(
          (event) => event._tag === "StepStarted" || event._tag === "StepEnded",
        );
        expect(steps).toEqual([
          { _tag: "StepStarted", step: "check" },
          {
            _tag: "StepEnded",
            step: "check",
            failure: expect.stringContaining("2 checks are red"),
          },
          { _tag: "StepStarted", step: "slow" },
          { _tag: "StepEnded", step: "slow", failure: null },
        ]);
        expect(events.filter(({ _tag }) => _tag === "LogWritten")).toEqual([
          {
            _tag: "LogWritten",
            level: "WARN",
            message: expect.stringContaining("Checks"),
            annotations: { file: "a.ts" },
          },
        ]);
        expect(events.at(-1)).toMatchObject({ _tag: "Ended" });
      }),
    ),
  20_000,
);

test(
  "a cancel during a step waits for its end",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("ApproveBesideStep");
        yield* Effect.sync(() => readLog(log)).pipe(
          Effect.repeat({
            until: (lines) => lines.includes("ran slow"),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
        const before = yield* eventsOf(id);

        const client = yield* connect(TOKEN);
        yield* client.runs.cancel({ params: { id } });
        expect((yield* waitFor(id, ...ended)).status).toBe("cancelled");

        const after = (yield* eventsOf(id, before.length)).filter(
          ({ _tag }) => _tag !== "LogWritten" && _tag !== "ApprovalRequested",
        );
        expect(after).toMatchObject([
          { _tag: "CancelRequested" },
          { _tag: "StepEnded", step: "slow", failure: null },
          { _tag: "Ended", status: "cancelled" },
        ]);
        expect(count(readLog(log), "ran slow")).toBe(1);
      }),
    ),
  20_000,
);

const waitForLine = (log: string, line: string) =>
  Effect.sync(() => readLog(log)).pipe(
    Effect.repeat({
      until: (lines) => lines.includes(line),
      schedule: Schedule.spaced("20 millis"),
    }),
    Effect.timeout("10 seconds"),
  );

/** The log also has lines of the worker and of the engine. */
const workOf = (log: string) =>
  readLog(log).filter((line) => /^(ran|began|ended|cleaned)/.test(line));

test(
  "a pause lets the step end and starts no other one until the resume",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("TwoSteps");
        yield* waitForLine(log, "ran first");

        const client = yield* connect(TOKEN);
        yield* client.runs.pause({ params: { id } });
        expect(yield* waitFor(id, "suspended")).toMatchObject({
          isPaused: true,
        });
        expect(workOf(log)).toEqual(["ran first", "ended first"]);

        // Long enough for the server to start a worker.
        yield* Effect.sleep("1 second");
        expect(workOf(log)).toEqual(["ran first", "ended first"]);

        yield* client.runs.resume({ params: { id } });
        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        expect(workOf(log)).toEqual([
          "ran first",
          "ended first",
          "ran second",
          "ended second",
          "cleaned",
        ]);

        const tags = (yield* eventsOf(id)).map(({ _tag }) => _tag);
        expect(tags.filter((tag) => !tag.startsWith("Step"))).toEqual([
          "WorkerStarted",
          "PauseRequested",
          "Suspended",
          "Resumed",
          "WorkerStarted",
          "Ended",
        ]);
      }),
    ),
  20_000,
);

test(
  "a pause also pauses the child runs, and an approval waits for the resume",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* deployApprove();
        const { id } = yield* submit("Parent");
        yield* waitForChildRuns(id, 3, "suspended");
        yield* waitFor(id, "suspended");

        const client = yield* connect(TOKEN);
        yield* client.runs.pause({ params: { id } });

        const children = (yield* client.runs.list()).filter(
          ({ parentId }) => parentId === id,
        );
        expect(children.map(({ isPaused }) => isPaused)).toEqual([
          true,
          true,
          true,
        ]);

        for (const child of children) yield* approve(child.id);
        yield* Effect.sleep("1 second");
        yield* waitForChildRuns(id, 3, "suspended");

        yield* client.runs.resume({ params: { id } });
        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
        expect(yield* sql`SELECT 1 FROM runs WHERE is_paused`).toEqual([]);
      }),
    ),
  40_000,
);

test(
  "a cancel ends a paused run",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("TwoSteps");
        yield* waitForLine(log, "ran first");

        const client = yield* connect(TOKEN);
        yield* client.runs.pause({ params: { id } });
        yield* waitFor(id, "suspended");
        yield* client.runs.cancel({ params: { id } });

        expect((yield* waitFor(id, ...ended)).status).toBe("cancelled");
        expect(workOf(log)).toEqual(["ran first", "ended first", "cleaned"]);
      }),
    ),
  20_000,
);

test(
  "a stop interrupts the step, does not repeat it and runs the finalizers",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("LongStep");
        yield* waitForLine(log, "ran first");

        const client = yield* connect(TOKEN);
        yield* client.runs.stop({ params: { id } });

        const run = yield* waitFor(id, ...ended).pipe(
          Effect.timeout("15 seconds"),
        );
        expect(run.status).toBe("cancelled");
        expect(workOf(log)).toEqual(["ran first", "cleaned"]);
      }),
    ),
  30_000,
);

test(
  "a drain ends the run after its current work",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("Drain");
        yield* waitForLine(log, "began");

        const client = yield* connect(TOKEN);
        yield* client.runs.drain({ params: { id } });

        const run = yield* waitFor(id, ...ended);
        expect(run).toMatchObject({ status: "succeeded", drain: "requested" });
        expect(workOf(log).at(-1)).toBe("ended");
      }),
    ),
  20_000,
);

test(
  "a run refuses a drain that its workflow does not support, and a pause while it ends",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id, log } = yield* submit("TwoSteps");
        yield* waitForLine(log, "ran first");
        const client = yield* connect(TOKEN);

        expect(
          yield* Effect.flip(client.runs.drain({ params: { id } })),
        ).toMatchObject({
          _tag: "ControlNotPossible",
          reason: "drain unsupported",
        });

        yield* client.runs.cancel({ params: { id } });
        expect(
          yield* Effect.flip(client.runs.pause({ params: { id } })),
        ).toMatchObject({ _tag: "ControlNotPossible", reason: "ending" });
      }),
    ),
  20_000,
);

test(
  "an approval arrives after a failed write of the database",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Approve");
        yield* waitFor(id, "suspended");

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SEQUENCE writes`;
        yield* sql`
          CREATE FUNCTION fail_first() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF nextval('writes') = 1 THEN RAISE 'write rejected'; END IF;
            RETURN NEW;
          END $$
        `;
        yield* sql`
          CREATE TRIGGER fail_first BEFORE INSERT ON runs_v1_messages
          FOR EACH ROW EXECUTE FUNCTION fail_first()
        `;

        yield* approve(id).pipe(Effect.timeout("10 seconds"));

        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");
      }),
    ),
  30_000,
);

test(
  "a request that waits for the end of the run changes nothing",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Approve");
        yield* waitFor(id, "suspended");
        const before = yield* eventsOf(id);

        const client = yield* connect(TOKEN);
        const costLimit = CostLimit.make(1);
        const requests = Effect.all(
          [
            Effect.flip(approve(id)),
            Effect.flip(client.runs.cancel({ params: { id } })),
            Effect.flip(
              client.runs.setCostLimit({
                params: { id },
                payload: { costLimit },
              }),
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.delay("200 millis"));

        const sql = yield* SqlClient.SqlClient;
        const end =
          sql`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = ${id}`.pipe(
            Effect.andThen(Effect.sleep("1 second")),
            sql.withTransaction,
          );

        const [errors] = yield* Effect.all([requests, end], {
          concurrency: "unbounded",
        });
        expect(errors.map(({ _tag }) => _tag)).toEqual([
          "RunEnded",
          "RunEnded",
          "RunEnded",
        ]);
        expect(yield* eventsOf(id)).toEqual(before);
      }),
    ),
  20_000,
);

test(
  "the events of an agent show its requests and tools",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { run } = yield* useAgent();
        const events = yield* eventsOf(run.id);

        const first = { agent: "sender", ask: "work", turn: 1 };
        const second = { ...first, turn: 2 };
        const request = (turn: typeof first, cost: number) => [
          { _tag: "RequestStarted", ...turn, model: "radius/model-a" },
          {
            _tag: "RequestEnded",
            ...turn,
            finishReason: "tool-calls",
            cost,
            inputTokens: expect.any(Number),
            outputTokens: expect.any(Number),
          },
        ];
        const tool = (index: number, name: string) => [
          { _tag: "ToolStarted", ...first, index, tool: name },
          {
            _tag: "ToolEnded",
            ...first,
            index,
            tool: name,
            isFailure: false,
          },
        ];

        expect(events).toEqual([
          { _tag: "WorkerStarted" },
          ...request(first, 0.25),
          ...tool(0, "read"),
          ...tool(1, "send"),
          ...tool(2, "put"),
          ...request(second, 0.5),
          { _tag: "Ended", status: "succeeded", failure: null },
        ] as typeof events);
      }),
    ),
  20_000,
);

test(
  "the events of a run show its crashes and its end",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Crash");
        const { failure } = yield* waitFor(id, ...ended);
        const events = yield* eventsOf(id);

        const crashes = [1, 2, 3, 4, 5].flatMap((crashes) => [
          { _tag: "WorkerStarted" },
          { _tag: "StepStarted", step: "crash" },
          { _tag: "WorkerCrashed", crashes, exitCode: 1 },
        ]);
        expect(events).toEqual([
          ...crashes,
          { _tag: "Ended", status: "failed", failure },
        ] as typeof events);

        const client = yield* connect(TOKEN);
        const unknown = RunId.make(crypto.randomUUID());
        const error = yield* Effect.flip(
          client.runs.events({ params: { id: unknown }, query: {} }),
        );
        expect(error._tag).toBe("RunNotFound");
      }),
    ),
  20_000,
);

test(
  "a run waits at its cost limit and continues after a higher limit",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);
        const { id, log } = yield* submit("UseAgent");
        const requests = () =>
          readLog(log).filter((line) => line.startsWith("request "));
        const setCostLimit = (dollars: number) =>
          client.runs.setCostLimit({
            params: { id },
            payload: { costLimit: CostLimit.make(dollars) },
          });

        expect(yield* waitFor(id, "suspended", ...ended)).toMatchObject({
          status: "suspended",
          cost: 0.25,
          costLimit: 0.2,
        });

        yield* setCostLimit(0.25);
        yield* Effect.sleep("2 seconds");
        expect((yield* waitFor(id, "suspended", ...ended)).status).toBe(
          "suspended",
        );
        expect(count(readLog(log), "worker")).toBe(2);
        expect(requests()).toHaveLength(1);

        yield* setCostLimit(0.3);
        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          cost: 0.75,
          costLimit: 0.3,
        });
        expect(requests()).toHaveLength(2);
        expect(count(readLog(log), "ran send")).toBe(1);

        const limits = (yield* eventsOf(id)).filter(({ _tag }) =>
          _tag.startsWith("CostLimit"),
        );
        expect(limits).toEqual([
          { _tag: "CostLimitReached", cost: 0.25, costLimit: 0.2 },
          { _tag: "CostLimitChanged", costLimit: 0.25 },
          { _tag: "CostLimitReached", cost: 0.25, costLimit: 0.25 },
          { _tag: "CostLimitChanged", costLimit: 0.3 },
        ] as typeof limits);

        const error = yield* Effect.flip(setCostLimit(1));
        expect(error._tag).toBe("RunEnded");
      }),
      { costLimit: CostLimit.make(0.2) },
    ),
  30_000,
);

test(
  "the conversation of an agent comes from its saved steps",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { run } = yield* useAgent();

        const conversation = yield* conversationOf(run.id);
        expect<unknown>(conversation).toEqual({
          prompt: "Begin.",
          turns: [
            FIRST_TURN,
            {
              turn: 2,
              parts: [
                {
                  _tag: "ToolCall",
                  tool: "answer",
                  params: SENT,
                  result: null,
                },
              ],
            },
          ],
        });
        expect(yield* conversationOf(run.id, "nobody")).toEqual({
          prompt: null,
          turns: [],
        });

        const unknown = RunId.make(crypto.randomUUID());
        const error = yield* Effect.flip(conversationOf(unknown));
        expect(error._tag).toBe("RunNotFound");
        const path = `/runs/${run.id}/conversation?agent=sender&ask=work`;
        expect((yield* HttpClient.get(path)).status).toBe(401);

        const changed = yield* sql`
          UPDATE runs_v1_replies AS reply
          SET payload = replace(reply.payload, '"result":"read"', ${String.raw`"result":"a\u0000b"`})
          FROM runs_v1_messages AS message
          WHERE message.request_id = reply.request_id
            AND message.payload::json->>'name' = 'agent/sender/work/1/tool/0'
          RETURNING reply.id
        `;
        expect(changed).toHaveLength(1);
        const { turns } = yield* conversationOf(run.id);
        expect<unknown>(turns[0]?.parts[0]).toEqual(
          resultOfTool("read", "a\0b"),
        );
      }),
    ),
  20_000,
);

test(
  "a run at its cost limit has the first turn of its conversation, also after a cancel",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);
        const { id } = yield* submit("UseAgent");
        yield* waitFor(id, "suspended", ...ended);

        const firstTurn = { prompt: "Begin.", turns: [FIRST_TURN] };
        expect<unknown>(yield* conversationOf(id)).toEqual(firstTurn);

        yield* client.runs.cancel({ params: { id } });
        yield* waitFor(id, ...ended);
        expect<unknown>(yield* conversationOf(id)).toEqual(firstTurn);
      }),
      { costLimit: CostLimit.make(0.2) },
    ),
  20_000,
);

test(
  "a suspended run shows when its timer ends, and then continues",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("Sleep");

        const { createdAt, wakesAt } = yield* waitFor(
          id,
          "suspended",
          ...ended,
        );
        const seconds =
          (Number(wakesAt?.epochMilliseconds) - createdAt.epochMilliseconds) /
          1_000;
        expect(seconds).toBeGreaterThan(3);
        expect(seconds).toBeLessThan(15);

        expect(yield* waitFor(id, ...ended)).toMatchObject({
          status: "succeeded",
          wakesAt: null,
        });
      }),
    ),
  20_000,
);

test("one approval does not count for a second one with the same name", () =>
  withProcessWorkers(
    Effect.gen(function* () {
      const { id, log } = yield* submit("ApproveTwice");
      yield* waitFor(id, "suspended", ...ended);
      yield* approve(id);

      const run = yield* waitFor(id, ...ended);
      expect(run.status).toBe("failed");
      expect(run.failure).toContain('approval "merge" twice');
      expect(readLog(log)).not.toContain("approved twice");
    }),
  ));

const childRunsOf = Effect.fn("childRunsOf")(function* (parentId: RunId) {
  const client = yield* connect(TOKEN);
  const runs = yield* client.runs.list();

  return runs.filter((run) => run.parentId === parentId);
});

const waitForChildRuns = Effect.fn("waitForChildRuns")(function* (
  parentId: RunId,
  number: number,
  status: Run["status"],
) {
  return yield* childRunsOf(parentId).pipe(
    Effect.repeat({
      until: (runs) =>
        runs.length === number && runs.every((run) => run.status === status),
      schedule: Schedule.spaced("50 millis"),
    }),
    Effect.timeout("30 seconds"),
  );
});

const deployApprove = Effect.fn("deployApprove")(function* () {
  const client = yield* connect(TOKEN);
  yield* client.workflows.deploy({ payload: { code: testBundle("Approve") } });
});

const succeeded = (run: string) => ({
  run,
  outcome: { _tag: "Succeeded", result: { total: 10 }, cost: 0 },
});

test(
  "a run waits without a worker until any child run ends",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        yield* deployApprove();
        const { id, log } = yield* submit("Parent");
        const children = yield* waitForChildRuns(id, 3, "suspended");
        const parent = yield* waitFor(id, "suspended");
        expect(parent).toMatchObject({
          parentId: null,
        });
        const awaited = parent.awaitedRuns.map((run) => run.id);
        expect(new Set(awaited)).toEqual(
          new Set(children.map((child) => child.id)),
        );
        yield* Effect.sleep("1 second");
        expect(count(readLog(log), "worker")).toBe(1);

        const inputs = new Map<string, RunId>();
        const client = yield* connect(TOKEN);
        for (const child of children) {
          const { input } = yield* client.runs.get({
            params: { id: child.id },
          });
          inputs.set((input as TestInput).log, child.id);
        }

        for (const name of ["2", "3", "1"]) {
          const child = RunId.make(inputs.get(`${log}-${name}`) ?? "");
          yield* approve(child);
          yield* waitFor(child, "succeeded");
        }

        const run = yield* waitFor(id, ...ended);
        expect(run).toMatchObject({ status: "succeeded" });
        expect(run.result).toEqual({
          ended: ["2", "3", "1"].map((name) => succeeded(name)),
        });
      }),
    ),
  40_000,
);

test(
  "a replay does not bring back the earlier content of a widget",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const { id } = yield* submit("ShowWidgets");
        const pages = (value: number) => ({
          name: "pages",
          widget: {
            _tag: "Counts",
            items: [{ label: "Merged", value, needsAttention: false }],
          },
        });
        const budget = {
          name: "budget",
          widget: {
            _tag: "Progress",
            label: "Today",
            value: 2,
            limit: 30,
            unit: "dollars",
          },
        };

        const suspended = yield* waitFor(id, "suspended");
        expect<unknown>(suspended.widgets).toEqual([pages(2), budget]);

        yield* approve(id);
        yield* eventsOf(id).pipe(
          Effect.repeat({
            until: (events) =>
              events.some(({ _tag }) => _tag === "StepStarted"),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
        const replayed = yield* waitFor(id, "running");
        expect<unknown>(replayed.widgets).toEqual([pages(2), budget]);

        const run = yield* waitFor(id, ...ended);
        expect(run.status).toBe("succeeded");
        expect<unknown>(run.widgets).toEqual([pages(3), budget]);
      }),
    ),
  20_000,
);

test(
  "a cancel ends the child runs before the finalizers of their parent",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* deployApprove();
        const { id, log } = yield* submit("Parent");
        yield* waitForChildRuns(id, 3, "suspended");
        yield* waitFor(id, "suspended");

        const client = yield* connect(TOKEN);
        yield* client.runs.cancel({ params: { id } });

        expect((yield* waitFor(id, ...ended)).status).toBe("cancelled");
        yield* waitForChildRuns(id, 3, "cancelled");
        expect(count(readLog(log), "cleaned")).toBe(1);
        expect(readLog(`${log}-1`)).toContain("cleaned");

        const late = yield* sql`
          SELECT 1 FROM run_events event
          JOIN runs child ON child.parent_id = event.run_id
          WHERE event.run_id = ${id} AND event.number =
              (SELECT max(number) FROM run_events WHERE run_id = ${id} AND event->>'_tag' = 'WorkerStarted')
            AND child.ended_at > event.created_at
        `;
        expect(late).toEqual([]);
      }),
    ),
  40_000,
);

test(
  "a refused child run gives its reason, and the end of a run cancels its child runs",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        yield* deployApprove();
        const { id } = yield* submit("Leave");

        const run = yield* waitFor(id, ...ended);
        expect(run).toMatchObject({
          status: "succeeded",
          result: [
            { _tag: "Refused", reason: expect.stringContaining("log") },
            {
              _tag: "Refused",
              reason: "No workflow with the name tests/Unknown is deployed",
            },
          ],
        });
        yield* waitForChildRuns(id, 1, "cancelled");
      }),
    ),
  40_000,
);

test(
  "a parent run survives a stop before and after each write",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        yield* deployApprove();

        const complete = Effect.fn(function* (
          options?: Pick<TestInput, "kill">,
        ) {
          const { id, log } = yield* submit("Parent", options);
          const children = yield* waitForChildRuns(id, 3, "suspended");
          yield* Effect.forEach(children, (child) => approve(child.id), {
            discard: true,
          });
          const run = yield* waitFor(id, ...ended);
          expect(yield* childRunsOf(id)).toHaveLength(3);

          return { run, lines: readLog(log) };
        });

        const { lines } = yield* complete();
        const kills = [1, 2].flatMap((worker) =>
          Array.from({ length: count(lines, `write ${worker}`) }, (_, i) => [
            { worker, write: i + 1, when: "before" as const },
            { worker, write: i + 1, when: "after" as const },
          ]).flat(),
        );
        expect(kills.length).toBeGreaterThan(10);

        const results = yield* Effect.forEach(
          kills,
          (kill) => complete({ kill }),
          { concurrency: 4 },
        );

        for (const { run } of results) {
          expect(run.status).toBe("succeeded");
          const { ended } = run.result as {
            ended: ReadonlyArray<{ run: string }>;
          };
          expect(ended.map((child) => child.run).toSorted()).toEqual([
            "1",
            "2",
            "3",
          ]);
        }
        expect(
          results.filter(({ lines }) => lines.includes("killed")).length,
        ).toBeGreaterThan(kills.length * 0.5);
      }),
    ),
  180_000,
);

test(
  "one place is enough for a parent and its child runs, and the oldest run starts first",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* deployApprove();
        const { id } = yield* submit("Parent");
        const children = yield* waitForChildRuns(id, 3, "suspended");

        yield* Effect.forEach(children, (child) => approve(child.id), {
          discard: true,
        });
        expect((yield* waitFor(id, ...ended)).status).toBe("succeeded");

        const starts = yield* sql`
          SELECT run_id AS id FROM run_events JOIN runs ON runs.id = run_id
          WHERE parent_id = ${id} AND event->>'_tag' = 'WorkerStarted'
          ORDER BY run_events.created_at LIMIT 3
        `;
        const oldestFirst = yield* sql`
          SELECT id FROM runs WHERE parent_id = ${id} ORDER BY created_at
        `;
        expect(starts).toEqual(oldestFirst);
      }),
      { maxActiveRuns: 1 },
    ),
  40_000,
);

test(
  "no more runs are active than the limit allows",
  () =>
    withProcessWorkers(
      Effect.gen(function* () {
        const running = yield* Effect.forEach([1, 2, 3], () =>
          submit("Background"),
        );
        const client = yield* connect(TOKEN);

        let most = 0;
        for (let i = 0; i < 40; i++) {
          const runs = yield* client.runs.list();
          most = Math.max(
            most,
            runs.filter(({ status }) => status === "running").length,
          );
          yield* Effect.sleep("20 millis");
        }

        expect(running).toHaveLength(3);
        expect(most).toBe(1);
      }),
      { maxActiveRuns: 1 },
    ),
  20_000,
);
