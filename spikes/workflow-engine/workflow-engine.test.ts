/** Spike 3: a run survives a stop at any point, and saved steps never run again. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { SQL } from "bun";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTemporaryPostgres } from "../postgres-storage/temporary-postgres.ts";
import {
  EXIT_LOCKED,
  type WorkerOptions,
  type WorkerReport,
} from "./worker.ts";

const SOURCE = join(import.meta.dir, "worker.ts");
const PID_NAMESPACE = [
  "unshare",
  "--user",
  "--map-current-user",
  "--pid",
  "--fork",
  "--kill-child",
  "--mount-proc",
];

let postgres: Awaited<ReturnType<typeof startTemporaryPostgres>>;
let admin: SQL;
let root: string;

beforeAll(async () => {
  postgres = await startTemporaryPostgres();
  admin = postgres.admin;
  root = await mkdtemp(join(tmpdir(), "segno-engine-"));
}, 30_000);

afterAll(async () => {
  await postgres?.stop();
  await rm(root, { recursive: true, force: true });
});

type Run = Pick<WorkerOptions, "socket" | "runId" | "directory" | "workflow">;

async function newRun(
  workflow: WorkerOptions["workflow"] = "FixIssue",
): Promise<Run> {
  return {
    socket: postgres.options.path,
    runId: crypto.randomUUID(),
    directory: await mkdtemp(join(root, "run-")),
    workflow,
  };
}

function spawnWorker(
  options: WorkerOptions,
  { entry = SOURCE, prefix = [] as string[], detached = false } = {},
) {
  return Bun.spawn(
    [
      ...prefix,
      process.execPath,
      "--no-install",
      entry,
      JSON.stringify(options),
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      detached,
    },
  );
}

/** Runs a worker to its end. Postgres can need a moment to release the lock of a killed worker. */
async function work(
  options: WorkerOptions,
  entry?: string,
): Promise<WorkerReport | "killed"> {
  for (;;) {
    const worker = spawnWorker(options, { entry });
    const [stdout, stderr] = await Promise.all([
      worker.stdout.text(),
      worker.stderr.text(),
      worker.exited,
    ]);
    if (worker.signalCode === "SIGKILL") return "killed";
    if (worker.exitCode === 0)
      return JSON.parse(stdout.trim().split("\n").at(-1)!) as WorkerReport;
    if (worker.exitCode !== EXIT_LOCKED) throw new Error(stderr);
    await Bun.sleep(20);
  }
}

async function report(
  options: WorkerOptions,
  entry?: string,
): Promise<WorkerReport> {
  const result = await work(options, entry);
  if (result === "killed") throw new Error("the worker was killed");
  return result;
}

const logOf = async (run: Run) =>
  (await readFile(join(run.directory, "log"), "utf8")).trim().split("\n");

async function promptsOf(run: Run): Promise<number> {
  const [row] =
    await admin`SELECT count(*)::int AS count FROM runs_v1.entries WHERE run_id = ${run.runId} AND record::text LIKE '%fix issue 1%'`;
  return row.count;
}

async function waitUntil(
  condition: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) return true;
    await Bun.sleep(20);
  }
  return false;
}

const isRunning = async (command: string) =>
  (await Bun.$`pgrep -f ${command}`.quiet().nothrow()).exitCode === 0;

const completed = (version = "source") => ({
  status: "completed",
  result: expect.stringContaining(
    `prepare ${version}, fixed, approved, publish ${version}`,
  ),
});

function expectSavedStepsRanOnce(log: string[]) {
  for (const step of ["prepare", "publish", "cleanup"]) {
    const saved = log.indexOf(`saved ${step}`);
    expect(saved).toBeGreaterThan(-1);
    expect(log.lastIndexOf(`run ${step}`)).toBeLessThan(saved);
  }
}

describe("workflow engine on pi-durable", () => {
  it("stops the worker while the run waits, and continues in a new one", async () => {
    const run = await newRun();
    expect((await report(run)).outcome).toBe("waiting");
    expect(await logOf(run)).toEqual([
      "run prepare",
      "saved prepare",
      "model request",
    ]);
    expect((await report({ ...run, action: "approve" })).outcome).toMatchObject(
      completed(),
    );
    const log = await logOf(run);
    expect(log.filter((event) => !event.startsWith("saved "))).toEqual([
      "run prepare",
      "model request",
      "run publish",
      "run cleanup",
    ]);
  }, 30_000);

  it("survives a kill before and after every commit", async () => {
    const clean = await newRun();
    const first = await report(clean);
    const second = await report({ ...clean, action: "approve" });
    const cases = [
      ...Array.from({ length: first.commits }, (_, index) => ({
        worker: "first" as const,
        commit: index + 1,
      })),
      ...Array.from({ length: second.commits }, (_, index) => ({
        worker: "second" as const,
        commit: index + 1,
      })),
    ].flatMap((point) =>
      (["before", "after"] as const).map((when) => ({ ...point, when })),
    );

    let kills = 0;
    const check = async ({ worker, commit, when }: (typeof cases)[number]) => {
      const run = await newRun();
      const kill = { commit, when };
      if (worker === "second") await report(run);
      // Timers decide how some progress commits are grouped, so a run can end before the last commit numbers.
      if (
        (await work({
          ...run,
          kill,
          action: worker === "second" ? "approve" : undefined,
        })) === "killed"
      )
        kills++;
      if (worker === "first")
        expect((await report(run)).outcome).toBe("waiting");
      expect(
        (await report({ ...run, action: "approve" })).outcome,
      ).toMatchObject(completed());
      expectSavedStepsRanOnce(await logOf(run));
      expect(await promptsOf(run)).toBe(1);
    };
    const queue = [...cases];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (
          let next = queue.shift();
          next !== undefined;
          next = queue.shift()
        ) {
          const point = next;
          await check(point).catch((error) => {
            throw new Error(`kill ${JSON.stringify(point)}`, { cause: error });
          });
        }
      }),
    );
    console.log(`killed ${kills} workers at ${cases.length} points`);
    expect(kills).toBeGreaterThan(cases.length * 0.8);
  }, 240_000);

  it("runs finalizers when a waiting run is cancelled, but not while it waits", async () => {
    const run = await newRun();
    await report(run);
    expect(await logOf(run)).not.toContain("run cleanup");
    expect((await report({ ...run, action: "cancel" })).outcome).toMatchObject({
      status: "aborted",
    });
    const log = await logOf(run);
    expect(log.filter((event) => event.startsWith("run "))).toEqual([
      "run prepare",
      "run cleanup",
    ]);
  }, 30_000);

  it("fails a run after five crashes, even with progress, unless the limit is raised", async () => {
    const crashAfterEachStep = async (restartLimit?: number) => {
      const run = await newRun("ManySteps");
      for (let number = 1; number <= 7; number++) {
        const result = await work({
          ...run,
          restartLimit,
          killAfterStep: `step-${number}`,
        });
        if (result !== "killed") return result.outcome;
      }
      return (await report({ ...run, restartLimit })).outcome;
    };
    expect(await crashAfterEachStep()).toMatchObject({ status: "faulted" });
    expect(await crashAfterEachStep(1_000)).toMatchObject({
      status: "completed",
    });
  }, 60_000);

  it("sleeps without a worker", async () => {
    const run = await newRun("Sleep");
    const { outcome, wakeAt } = await report(run);
    expect(outcome).toBe("waiting");
    await Bun.sleep(wakeAt! - Date.now());
    expect((await report(run)).outcome).toMatchObject({ status: "completed" });
    const log = await logOf(run);
    expect(log.filter((event) => event.startsWith("run "))).toEqual([
      "run before",
      "run after",
    ]);
  }, 30_000);

  it("ends a run whose approval came before the timeout", async () => {
    const run = await newRun("ApproveInTime");
    expect((await report(run)).outcome).toBe("waiting");
    expect((await report({ ...run, action: "approve" })).outcome).toMatchObject(
      {
        status: "completed",
        result: expect.stringContaining("approved"),
      },
    );
  }, 30_000);

  it("continues a run on its own bundle after the workflow changed", async () => {
    const build = async (version: string) => {
      const result = await Bun.build({
        entrypoints: [SOURCE],
        outdir: join(root, version),
        target: "bun",
        minify: { whitespace: true },
        define: { "process.env.WORKFLOW_VERSION": JSON.stringify(version) },
      });
      return result.outputs[0]!.path;
    };
    const v1 = await build("v1");
    const run = await newRun();
    await report(run, v1);
    const v2 = await build("v2");
    const other = await newRun();
    await report(other, v2);
    expect(
      (await report({ ...run, action: "approve" }, v1)).outcome,
    ).toMatchObject(completed("v1"));
    expect(
      (await report({ ...other, action: "approve" }, v2)).outcome,
    ).toMatchObject(completed("v2"));
  }, 30_000);

  it("refuses a second worker, and stops agent commands only with a PID namespace", async () => {
    const start = async (prefix: string[]) => {
      const run = await newRun();
      const agentCommand = `sleep 3${Math.floor(Math.random() * 1e8)}`;
      const worker = spawnWorker(
        { ...run, agentCommand },
        { prefix, detached: true },
      );
      expect(await waitUntil(() => isRunning(`^${agentCommand}`))).toBe(true);
      return { run, agentCommand, worker };
    };

    const grouped = await start([]);
    const second = spawnWorker(grouped.run);
    expect(await second.exited).toBe(EXIT_LOCKED);
    process.kill(-grouped.worker.pid, "SIGKILL");
    await grouped.worker.exited;
    await Bun.sleep(200);
    expect(await isRunning(`^${grouped.agentCommand}`)).toBe(true);
    await Bun.$`pkill -KILL -f ${grouped.agentCommand}`.quiet().nothrow();

    const isolated = await start(PID_NAMESPACE);
    isolated.worker.kill("SIGKILL");
    await isolated.worker.exited;
    expect(
      await waitUntil(
        async () => !(await isRunning(`^${isolated.agentCommand}`)),
        2_000,
      ),
    ).toBe(true);
  }, 30_000);
});
