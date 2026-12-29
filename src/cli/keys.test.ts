import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno, SEGNO } from "../testing/cli.ts";
import { runInKeyringSession } from "../testing/keyring.ts";

const DATABASE = "postgres://localhost/segno";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "segno-keys-"));
  await segno(
    ["setup"],
    [{ prompt: "Address of the database", text: DATABASE }],
  );
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const segno = (
  args: ReadonlyArray<string>,
  answers: ReadonlyArray<{ prompt: string; text: string }> = [],
  keyring: "locked" | "unlocked" = "unlocked",
) => runInKeyringSession([...SEGNO, ...args], { home, keyring, answers });

const add = (name: string, text: string) =>
  segno(["key", "add", "radius", name], [{ prompt: "API key", text }]);

const secretOf = async (name: string) => {
  const { output } = await runInKeyringSession(
    [
      process.execPath,
      "-e",
      `console.log(String(await Bun.secrets.get({ service: "segno", name: "${name}" })))`,
    ],
    { home, keyring: "unlocked" },
  );

  return output.trim();
};

const saveOldKey = (value: string) =>
  runInKeyringSession(
    [
      process.execPath,
      "-e",
      `await Bun.secrets.set({ service: "segno", name: "SEGNO_RADIUS_API_KEY", value: "${value}" })`,
    ],
    { home, keyring: "unlocked" },
  );

test("keys can be added, replaced, listed and removed", async () => {
  expect((await segno(["key", "list"])).output).toContain("No API keys");

  const outputs = [
    await add("work", "first-text"),
    await add("home", "second-text"),
    await add("work", "third-text"),
    await segno(["key", "list"]),
  ];
  for (const { exitCode, output } of outputs) {
    expect(exitCode).toBe(0);
    expect(output).not.toContain("-text");
  }
  expect(outputs.at(-1)?.output.split(/\s+/)).toEqual(
    expect.arrayContaining(["radius/work", "radius/home"]),
  );
  expect(JSON.parse(await secretOf("SEGNO_API_KEYS"))).toEqual({
    radius: { work: "third-text", home: "second-text" },
  });

  expect((await segno(["key", "remove", "radius", "work"])).exitCode).toBe(0);
  const missing = await segno(["key", "remove", "radius", "work"]);
  expect(missing.exitCode).toBe(1);
  expect(missing.output).toContain("No saved key has the name radius/work");
  expect((await segno(["key", "list"])).output).not.toContain("radius/work");
}, 30_000);

test("the key of an earlier version is the default key", async () => {
  await saveOldKey("old-text");
  expect((await segno(["key", "list"])).output).toContain("radius/default");

  expect((await segno(["key", "remove", "radius", "default"])).exitCode).toBe(
    0,
  );

  expect(await secretOf("SEGNO_RADIUS_API_KEY")).toBe("null");
  expect((await segno(["key", "list"])).output).toContain("No API keys");
});

test("a locked keyring keeps its keys", async () => {
  await add("work", "first-text");

  const locked = await segno(["key", "add", "radius", "home"], [], "locked");
  expect(locked.exitCode).toBe(1);
  expect(locked.output).toContain("Cannot use the keyring");

  const list = await segno(["key", "list"], [], "locked");
  expect(list.exitCode).toBe(1);
  expect(list.output).toContain("unlock the keyring");

  expect((await segno(["key", "list"])).output).toContain("radius/work");
});

test("invalid keys in the environment are not shown", async () => {
  const { exitCode, stdout, stderr } = await runSegno(["key", "list"], {
    SEGNO_TOKEN: "a-token-for-the-tests",
    SEGNO_API_KEYS: '{"radius":"the-text"}',
  });

  expect(exitCode).toBe(1);
  expect(stderr).toContain("SEGNO_API_KEYS");
  expect(stdout + stderr).not.toContain("the-text");
});
