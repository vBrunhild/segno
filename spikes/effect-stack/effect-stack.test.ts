import { afterAll, beforeAll, expect, test } from "bun:test";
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
const COST_OF_ONE_REPLY = 0.0061;

let postgres: Awaited<ReturnType<typeof startTemporaryPostgres>>;
let directory: string;

beforeAll(async () => {
  postgres = await startTemporaryPostgres();
  directory = await mkdtemp(join(tmpdir(), "segno-effect-stack-"));
  // Creates the tables, so that parallel tests do not race to create them.
  await (await newRun()).send("start");
});
afterAll(async () => {
  await postgres?.stop();
  if (directory) await rm(directory, { recursive: true });
});

async function newRun(
  workflow: WorkerOptions["workflow"] = "FixIssue",
  program = SOURCE,
) {
  const options: WorkerOptions = {
    socket: postgres.options.path as string,
    runId: crypto.randomUUID(),
    directory: await mkdtemp(join(directory, "run-")),
    workflow,
  };
  const spawn = (extra: Partial<WorkerOptions>) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-install",
        program,
        JSON.stringify({ ...options, ...extra }),
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 20_000 },
    );
  return {
    id: options.runId,
    spawn,
    send: async (send: NonNullable<WorkerOptions["send"]>) => {
      const client = spawn({ send });
      const errors = await client.stderr.text();
      if ((await client.exited) !== 0) throw new Error(errors);
    },
    work: async (): Promise<WorkerReport> => {
      const worker = spawn({});
      const [output, errors] = await Promise.all([
        worker.stdout.text(),
        worker.stderr.text(),
      ]);
      if ((await worker.exited) !== 0)
        throw new Error(`worker: ${worker.signalCode} ${errors}`);
      return JSON.parse(output.trim().split("\n").at(-1)!);
    },
    killAt: async (kill: NonNullable<WorkerOptions["kill"]>) => {
      const worker = spawn({ kill });
      await worker.exited;
      expect(worker.signalCode).toBe("SIGKILL");
    },
    log: async (): Promise<string[]> =>
      (await readFile(join(options.directory, "log"), "utf8"))
        .trim()
        .split("\n"),
  };
}

const count = (log: string[], event: string) =>
  log.filter((line) => line === event).length;

/** The effect of each step, and the name of the step that saves it. */
const EFFECTS = {
  "run prepare": "prepare",
  "model request 1": "fix/1/reply",
  "tool read_issue": "fix/1/tool/call-1",
  "tool post_comment": "fix/1/tool/call-2",
  "model request 2": "fix/2/reply",
  "run publish": "publish",
  "run cleanup": "cleanup",
};

function expectNothingRepeated(log: string[]) {
  for (const [effect, step] of Object.entries(EFFECTS)) {
    const saved = log.indexOf(`saved ${step}`);
    if (saved === -1) continue;
    expect(log.slice(saved)).not.toContain(effect);
    expect(count(log, `saved ${step}`)).toBe(1);
  }
  expect(count(log, "tool post_comment")).toBeLessThanOrEqual(1);
}

async function savedReplies(
  runId: string,
): Promise<{ cost: number; costIncomplete: boolean }[]> {
  const rows = await postgres.admin`
    SELECT r.payload::text AS payload FROM cluster_messages m
    JOIN cluster_replies r ON r.request_id = m.request_id
    WHERE m.entity_id = ${runId} AND m.tag = 'activity' AND m.payload::text LIKE '%/reply"%'`;
  return rows.map(({ payload }: { payload: string }) => ({
    cost: Number(/"cost":([\d.e-]+)/.exec(payload)![1]),
    costIncomplete: payload.includes('"costIncomplete":true'),
  }));
}

test("a run waits without a process and continues in a new one", async () => {
  const run = await newRun();
  await run.send("start");
  expect((await run.work()).status).toBe("waiting");
  expect(await run.log()).not.toContain("run cleanup");
  expect((await run.work()).status).toBe("waiting");
  await run.send("approve");
  expect(await run.work()).toMatchObject({
    status: "succeeded",
    result: "prepare source, fixed, approved, publish source",
  });
  const log = await run.log();
  for (const effect of Object.keys(EFFECTS)) expect(count(log, effect)).toBe(1);
  expect(await savedReplies(run.id)).toEqual([
    { cost: COST_OF_ONE_REPLY, costIncomplete: false },
    { cost: COST_OF_ONE_REPLY, costIncomplete: false },
  ]);
});

test("a run survives a kill before and after every write", async () => {
  const reference = await newRun();
  await reference.send("start");
  const beforeApproval = (await reference.work()).writes;
  await reference.send("approve");
  const afterApproval = (await reference.work()).writes;
  expect(beforeApproval).toBeGreaterThan(10);
  expect(afterApproval).toBeGreaterThan(4);

  const kills = [
    ...Array.from({ length: beforeApproval }, (_, i) => ({
      approved: false,
      write: i + 1,
    })),
    ...Array.from({ length: afterApproval }, (_, i) => ({
      approved: true,
      write: i + 1,
    })),
  ].flatMap((kill) => [
    { ...kill, when: "before" as const },
    { ...kill, when: "after" as const },
  ]);
  const failures: string[] = [];
  let incomplete = 0;
  const check = async ({ approved, write, when }: (typeof kills)[number]) => {
    const run = await newRun();
    await run.send("start");
    if (!approved) await run.killAt({ write, when });
    expect((await run.work()).status).toBe("waiting");
    await run.send("approve");
    if (approved) await run.killAt({ write, when });
    expect(await run.work()).toMatchObject({
      status: "succeeded",
      result: "prepare source, fixed, approved, publish source",
    });
    expectNothingRepeated(await run.log());
    const replies = await savedReplies(run.id);
    expect(replies.map(({ cost }) => cost)).toEqual([
      COST_OF_ONE_REPLY,
      COST_OF_ONE_REPLY,
    ]);
    if (replies.some(({ costIncomplete }) => costIncomplete)) incomplete++;
  };
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let kill = kills.pop(); kill; kill = kills.pop())
        await check(kill).catch((error) =>
          failures.push(`${JSON.stringify(kill)}: ${error}`),
        );
    }),
  );
  console.log({ beforeApproval, afterApproval, incomplete });
  expect(failures).toEqual([]);
  expect(incomplete).toBeGreaterThan(0);
}, 120_000);

test("only one worker works on a run, and it stops when it loses its lock", async () => {
  const run = await newRun();
  await run.send("start");
  const first = run.spawn({ modelDelay: 5_000 });
  while (!(await run.log().catch((): string[] => [])).includes("saved prepare"))
    await Bun.sleep(20);
  expect(await run.spawn({}).exited).toBe(EXIT_LOCKED);
  await postgres.admin`
    SELECT pg_terminate_backend(pid) FROM pg_locks
    WHERE locktype = 'advisory' AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${run.id}, 0)`;
  await first.exited;
  expect(first.signalCode).toBe("SIGKILL");
  expect((await run.work()).status).toBe("waiting");
  expectNothingRepeated(await run.log());
});

test("a cancelled run cleans up once", async () => {
  const run = await newRun();
  await run.send("start");
  await run.work();
  await run.send("cancel");
  expect((await run.work()).status).toBe("interrupted");
  const log = await run.log();
  expect(count(log, "run cleanup")).toBe(1);
  expect(log).not.toContain("run publish");
});

test("a sleeping run reports when it needs a worker", async () => {
  const run = await newRun("Sleep");
  await run.send("start");
  const { status, wakeAt } = await run.work();
  expect(status).toBe("waiting");
  await Bun.sleep(wakeAt! - Date.now() + 10);
  expect(await run.work()).toMatchObject({
    status: "succeeded",
    result: "after source",
  });
  expect(count(await run.log(), "run before")).toBe(1);
});

test("two versions with unfinished runs each keep their own code", async () => {
  const runs = await Promise.all(
    ["v1", "v2"].map(async (version) => {
      const outdir = join(directory, version);
      await Bun.build({
        entrypoints: [SOURCE],
        outdir,
        target: "bun",
        minify: { whitespace: true },
        define: { "process.env.WORKFLOW_VERSION": JSON.stringify(version) },
      });
      return {
        version,
        run: await newRun("FixIssue", join(outdir, "worker.js")),
      };
    }),
  );
  for (const { run } of runs) await run.send("start");
  for (const { run } of runs) expect((await run.work()).status).toBe("waiting");
  for (const { run } of runs) await run.send("approve");
  for (const { version, run } of runs)
    expect((await run.work()).result).toBe(
      `prepare ${version}, fixed, approved, publish ${version}`,
    );
});
