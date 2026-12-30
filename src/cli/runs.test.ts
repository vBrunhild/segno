import { SQL } from "bun";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { runSegno, startServer } from "../testing/cli.ts";
import { startPostgres } from "../testing/postgres.ts";

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let server: Awaited<ReturnType<typeof startServer>>;
let sql: SQL;
beforeAll(async () => {
  postgres = await startPostgres();
  const { url } = await postgres.createDatabase();
  server = await startServer({ SEGNO_TOKEN: TOKEN, SEGNO_DATABASE_URL: url });
  sql = new SQL(url, { max: 1 });
});
afterAll(async () => {
  await sql.close();
  await server.stop();
  await postgres.stop();
});
beforeEach(async () => {
  await sql`DELETE FROM run_events`;
  await sql`DELETE FROM approvals`;
  await sql`DELETE FROM runs`;
});

const segno = (...args: ReadonlyArray<string>) =>
  runSegno(args, { SEGNO_TOKEN: TOKEN, SEGNO_URL: server.url });

async function insertRun(run: {
  readonly name: string;
  readonly status: string;
  readonly result?: unknown;
  readonly failure?: string;
  readonly isTrial?: boolean;
  readonly minutesAgo?: number;
}): Promise<string> {
  const { name, status, result, failure = null, minutesAgo = 0 } = run;
  const hasEnded = status !== "suspended";
  const workKey = run.isTrial === true ? null : crypto.randomUUID();
  const [row] = await sql`
    INSERT INTO runs (workflow, work_key, attempt, status, input, cost_limit, result, failure, created_at, ended_at)
    VALUES (
      ${`tests/${name}`}, ${workKey}, 1, ${status}, '{"page":"start"}', 5,
      ${result === undefined ? null : JSON.stringify(result)}::text::json, ${failure},
      now() - ${minutesAgo} * interval '1 minute',
      CASE WHEN ${hasEnded} THEN now() END
    )
    RETURNING id
  `;

  return row.id;
}

test("status shows the runs in progress and the last ended runs", async () => {
  expect((await segno("status")).stdout).toBe("No runs yet\n");

  const waiting = await insertRun({
    name: "Waiting",
    status: "suspended",
    minutesAgo: 60,
  });
  await sql`INSERT INTO approvals (run_id, name) VALUES (${waiting}, 'merge')`;
  for (let number = 1; number <= 12; number++)
    await insertRun({
      name: `Ended${number}`,
      status: "succeeded",
      isTrial: number === 1,
      minutesAgo: number,
    });

  const { exitCode, stdout } = await segno("status");

  expect(exitCode).toBe(0);
  const [, first, ...ended] = stdout.trimEnd().split("\n");
  expect(first).toContain(waiting);
  expect(first).toContain("approval of merge");
  expect(ended.map((line) => /tests\/(\w+)/.exec(line)?.[1])).toEqual(
    Array.from({ length: 10 }, (_, index) => `Ended${index + 1}`),
  );
  expect(ended[0]).toContain("(trial, not live)");
});

test("status of one run shows its result or its failure", async () => {
  const succeeded = await insertRun({
    name: "Good",
    status: "succeeded",
    result: "first line\nred \u001b[31mtext\u009b0m",
    isTrial: true,
  });
  const failed = await insertRun({
    name: "Bad",
    status: "failed",
    failure: "the tests\u001b]0;title\u0007 fail",
  });

  const good = await segno("status", succeeded);
  expect(good.exitCode).toBe(0);
  expect(good.stdout).toContain("tests/Good (trial, not live)");
  expect(good.stdout).toContain('"page": "start"');
  expect(good.stdout).toContain("Result:\nfirst line\nred [31mtext0m\n");

  const bad = await segno("status", failed);
  expect(bad.stdout).toContain("Failure:\nthe tests]0;title fail\n");
  expect(bad.stdout).not.toContain("Result:");
});

test("cancel saves the request", async () => {
  const id = await insertRun({ name: "Waiting", status: "suspended" });

  const { exitCode, stdout } = await segno("run", "cancel", id);

  expect(exitCode).toBe(0);
  expect(stdout).toContain(id);
  expect(
    Array.from(await sql`SELECT cancel_requested FROM runs WHERE id = ${id}`),
  ).toEqual([{ cancel_requested: true }]);
});

test("a command that cannot work gives the reason", async () => {
  const ended = await insertRun({ name: "Good", status: "succeeded" });
  const unknown = crypto.randomUUID();
  using starting = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("starting", { status: 503 }),
  });

  for (const [args, env, reasons] of [
    [["run", "cancel", ended], {}, [ended, '"succeeded"']],
    [["run", "cancel", unknown], {}, [`No run has the ID ${unknown}`]],
    [["status", unknown], {}, [`No run has the ID ${unknown}`]],
    [
      ["status"],
      { SEGNO_URL: "http://127.0.0.1:1" },
      ["http://127.0.0.1:1", "segno serve"],
    ],
    [["status"], { SEGNO_TOKEN: "a-wrong-token-for-tests" }, ["SEGNO_TOKEN"]],
    [["status"], { SEGNO_URL: starting.url.href }, ["status 503"]],
  ] as const) {
    const { exitCode, stdout, stderr } = await runSegno(args, {
      SEGNO_TOKEN: TOKEN,
      SEGNO_URL: server.url,
      ...env,
    });

    expect(exitCode).toBe(1);
    for (const reason of reasons) expect(stderr).toContain(reason);
    expect(stdout + stderr).not.toMatch(/^\s+at .+:\d+/m);
    expect(stdout + stderr).not.toMatch(/a-(wrong-)?token-for/);
  }
}, 20_000);

test("an invalid ID shows the help", async () => {
  const { exitCode, stdout, stderr } = await segno("run", "cancel", "1");

  expect(exitCode).toBe(1);
  expect(stdout + stderr).toContain("USAGE");
});
