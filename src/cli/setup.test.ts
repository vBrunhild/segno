import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno, SEGNO } from "../testing/cli.ts";
import { runInKeyringSession } from "../testing/keyring.ts";

const DATABASE = "postgres://owner:database-password@localhost/segno";
const KEY = "first-radius-key";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "segno-setup-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const setup = (database: string, key: string) =>
  runInKeyringSession([...SEGNO, "setup"], {
    home,
    keyring: "unlocked",
    answers: [
      { prompt: "Address of the database", text: database },
      { prompt: "API key of Radius", text: key },
    ],
  });

async function readSaved() {
  const program = `
    const names = ["SEGNO_TOKEN", "SEGNO_DATABASE_URL", "SEGNO_RADIUS_API_KEY"];
    const values = await Promise.all(
      names.map((name) => Bun.secrets.get({ service: "segno", name })),
    );
    console.log(JSON.stringify(values));
  `;
  const { output } = await runInKeyringSession(
    [process.execPath, "-e", program],
    { home, keyring: "unlocked" },
  );
  const [token, database, key] = JSON.parse(output) as Array<string | null>;

  return { token, database, key };
}

test("setup saves a new token and both answers, and shows none of them", async () => {
  const { exitCode, output } = await setup(DATABASE, KEY);

  expect(exitCode).toBe(0);
  const saved = await readSaved();
  expect(saved).toEqual({
    token: expect.stringMatching(/^[0-9a-f]{64}$/),
    database: DATABASE,
    key: KEY,
  });

  const files = new Bun.Glob("**/*").scan({
    cwd: home,
    dot: true,
    absolute: true,
  });
  const texts = [output];
  for await (const file of files) texts.push(await Bun.file(file).text());
  for (const secret of [saved.token ?? "", DATABASE, KEY])
    expect(texts.filter((text) => text.includes(secret))).toEqual([]);
});

test("a second setup changes only the answers with text", async () => {
  await setup(DATABASE, KEY);
  const first = await readSaved();

  expect((await setup("", "second-radius-key")).exitCode).toBe(0);

  expect(await readSaved()).toEqual({ ...first, key: "second-radius-key" });
});

test("setup does not ask for a database that the environment has", async () => {
  const { exitCode, output } = await runInKeyringSession([...SEGNO, "setup"], {
    home,
    keyring: "unlocked",
    answers: [{ prompt: "API key of Radius", text: KEY }],
    env: { SEGNO_DATABASE_URL: DATABASE },
  });

  expect(exitCode).toBe(0);
  expect(output).not.toContain("Address of the database");
  expect(await readSaved()).toMatchObject({ database: null, key: KEY });
});

test("a locked keyring stops the setup and keeps its token", async () => {
  await setup(DATABASE, KEY);
  const first = await readSaved();

  const locked = await runInKeyringSession([...SEGNO, "setup"], {
    home,
    keyring: "locked",
  });

  expect(locked.exitCode).toBe(1);
  expect(locked.output).toContain("Cannot use the keyring");
  expect(await readSaved()).toEqual(first);
});

test("without a keyring, setup names the variables of the environment", async () => {
  const { exitCode, stderr } = await runSegno(["setup"]);

  expect(exitCode).toBe(1);
  expect(stderr).toContain("SEGNO_DATABASE_URL");
  expect(stderr).not.toMatch(/^\s+at /m);
});
