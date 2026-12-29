import { SQL } from "bun";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno, startServer } from "../testing/cli.ts";
import { startPostgres } from "../testing/postgres.ts";

setDefaultTimeout(60_000);

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let server: Awaited<ReturnType<typeof startServer>>;
let sql: SQL;
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "segno-start-runs-"));
  postgres = await startPostgres();
  const { url } = await postgres.createDatabase();
  server = await startServer({
    SEGNO_TOKEN: TOKEN,
    SEGNO_DATABASE_URL: url,
    SEGNO_API_KEYS: '{"radius":{"work":"the-text-of-the-key"}}',
  });
  sql = new SQL(url, { max: 1 });
});
afterAll(async () => {
  await sql.close();
  await server.stop();
  await postgres.stop();
  await rm(home, { recursive: true, force: true });
});

const segno = (...args: ReadonlyArray<string>) =>
  runSegno(args, {
    SEGNO_TOKEN: TOKEN,
    SEGNO_URL: server.url,
    XDG_DATA_HOME: home,
  });

/** `result` is an expression of the type `string`. */
const writeWorkflow = (fullName: string, result: string) => {
  const [repository = "", name = ""] = fullName.split("/");

  return Bun.write(
    join(home, "segno/repositories", repository, "workflows", name, "main.ts"),
    `import { Effect, Schema } from "effect";
import { defineWorkflow } from "segno";

export default defineWorkflow({
  name: "${name}",
  description: "A test",
  input: Schema.Struct({ page: Schema.String }),
  output: Schema.String,
  sameWork: ({ page }) => page,
  run: ({ page }) => Effect.succeed(${result}),
});
`,
  );
};

const idIn = (stdout: string) => /^Run: +(\S+)$/m.exec(stdout)?.[1] ?? "";

/** Waits until the run that a command started succeeds. */
async function resultOf(started: Awaited<ReturnType<typeof segno>>) {
  expect(started).toMatchObject({ exitCode: 0, stderr: "" });

  const deadline = Date.now() + 20_000;
  while (true) {
    const { stdout } = await segno("status", idIn(started.stdout));
    if (/^Status: +succeeded$/m.test(stdout)) return stdout;
    if (Date.now() > deadline || /^Status: +failed$/m.test(stdout))
      throw new Error(`The run did not succeed:\n${stdout}`);

    await Bun.sleep(100);
  }
}

test("a workflow goes from a trial to a live run", async () => {
  await writeWorkflow("own/Hello", '"first " + page');
  const input = '{"page":"start"}';

  const trial = await segno("try", "Hello", input);
  expect(trial.stdout).toContain("not live");
  expect(trial.stdout).toContain("own/Hello (trial, not live)");
  expect(await resultOf(trial)).toContain("first start");
  const secondTrial = await segno("try", "Hello", input);
  expect(idIn(secondTrial.stdout)).not.toBe(idIn(trial.stdout));

  const tooEarly = await segno("submit", "Hello", input);
  expect(tooEarly.exitCode).toBe(1);
  expect(tooEarly.stderr).toContain("segno deploy Hello");

  const deployed = await segno("deploy", "Hello");
  expect(deployed.exitCode).toBe(0);
  expect(deployed.stdout).toMatch(
    /^own\/Hello is live with version [\da-f]{12}$/m,
  );

  const submitted = await segno("submit", "Hello", input);
  expect(submitted.stdout).toContain("A run started");
  expect(await resultOf(submitted)).toContain("first start");

  const same = await segno("submit", "own/Hello", input);
  expect(same.exitCode).toBe(0);
  expect(idIn(same.stdout)).toBe(idIn(submitted.stdout));
  expect(same.stdout).toContain("--again");
  expect(same.stdout).toContain("first start");

  const again = await segno("submit", "Hello", input, "--again");
  expect(again.stdout).toMatch(/^Attempt: +2$/m);
  await resultOf(again);

  // The type is wrong, but the code still runs.
  await writeWorkflow("own/Hello", '["second", page] as const');
  const refused = await segno("deploy", "Hello");
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("own/Hello has type errors");
  expect(idIn((await segno("try", "Hello", input)).stdout)).not.toBe("");
  const next = await segno("submit", "Hello", '{"page":"next"}');
  expect(await resultOf(next)).toContain("first next");

  expect(Array.from(await sql`SELECT DISTINCT source FROM tasks`)).toEqual([
    { source: "cli" },
  ]);
});

test("a run shows the name of its API key", async () => {
  await writeWorkflow("own/Keys", "page");
  await segno("deploy", "Keys");
  const input = '{"page":"a"}';

  const unknown = await segno("submit", "Keys", input, "--key", "radius=other");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain("has the name other. Saved names: work");

  const typo = await segno("submit", "Keys", input, "--key", "radios=work");
  expect(typo.exitCode).toBe(1);
  expect(typo.stderr).toContain("radios");

  const submitted = await segno(
    "submit",
    "Keys",
    input,
    "--key",
    "radius=work",
  );
  expect(await resultOf(submitted)).toMatch(/^API keys: +radius\/work$/m);

  const trial = await segno("try", "Keys", input, "--key", "radius=work");
  expect(await resultOf(trial)).toMatch(/^API keys: +radius\/work$/m);
});

test("a second deploy of the same code changes nothing", async () => {
  await writeWorkflow("own/Same", "page");
  await segno("deploy", "Same");

  const { exitCode, stdout } = await segno("deploy", "Same");

  expect(exitCode).toBe(0);
  expect(stdout).toContain("own/Same was already live");
});

test("a name in two repositories needs the repository", async () => {
  for (const repository of ["one", "two"]) {
    await writeWorkflow(`${repository}/Shared`, `"${repository} " + page`);
    await segno("deploy", `${repository}/Shared`);
  }

  const { exitCode, stderr } = await segno("submit", "Shared", '{"page":"a"}');
  expect(exitCode).toBe(1);
  expect(stderr).toContain("one/Shared");
  expect(stderr).toContain("two/Shared");

  const full = await segno("submit", "two/Shared", '{"page":"a"}');
  expect(await resultOf(full)).toContain("two a");
});

test("a wrong input gives the reason and starts no run", async () => {
  await writeWorkflow("own/Strict", "page");
  await segno("deploy", "Strict");

  for (const command of ["try", "submit"]) {
    const notJson = await runSegno([command, "Strict", "{page}"], {
      SEGNO_TOKEN: TOKEN,
      SEGNO_URL: "http://127.0.0.1:1",
      XDG_DATA_HOME: home,
    });
    expect(notJson.exitCode).toBe(1);
    expect(notJson.stdout + notJson.stderr).toContain("JSON");
    expect(notJson.stderr).not.toContain("No answer");

    const wrongField = await segno(command, "Strict", '{"title":"a"}');
    expect(wrongField.exitCode).toBe(1);
    expect(wrongField.stderr).toContain("page");
  }

  const [{ count }] =
    await sql`SELECT count(*)::int FROM runs WHERE workflow = 'own/Strict'`;
  expect(count).toBe(0);
});
