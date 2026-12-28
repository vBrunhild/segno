import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno, startServer } from "../testing/cli.ts";
import { runInKeyringSession } from "../testing/keyring.ts";
import { startPostgres } from "../testing/postgres.ts";

const TOKEN = "a-token-for-the-tests";
const NO_POSTGRES = "postgres://owner:database-password@127.0.0.1:1/segno";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

/** Saves the secrets in a new keyring, starts the server and gives the status of a request. */
async function serveWithKeyring(
  secrets: Record<string, string>,
  env: Record<string, string> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "segno-serve-"));
  const program = `
    import { startServer } from ${JSON.stringify(join(import.meta.dir, "../testing/cli.ts"))};

    for (const [name, value] of Object.entries(${JSON.stringify(secrets)}))
      await Bun.secrets.set({ service: "segno", name, value });

    const { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR } = process.env;
    const { url, stop } = await startServer({
      DBUS_SESSION_BUS_ADDRESS,
      XDG_RUNTIME_DIR,
      ...${JSON.stringify(env)},
    });
    const { status } = await fetch(url + "/runs", {
      headers: { authorization: "Bearer ${TOKEN}" },
    });
    await stop();
    console.log("status " + status);
  `;

  try {
    return await runInKeyringSession([process.execPath, "-e", program], {
      home,
      keyring: "unlocked",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("the server starts with the secrets from the keyring", async () => {
  const { url } = await postgres.createDatabase();

  const { output } = await serveWithKeyring({
    SEGNO_TOKEN: TOKEN,
    SEGNO_DATABASE_URL: url,
  });

  expect(output).toContain("status 200");
}, 20_000);

test("the environment has priority over the keyring", async () => {
  const { url } = await postgres.createDatabase();

  const { output } = await serveWithKeyring(
    { SEGNO_TOKEN: TOKEN, SEGNO_DATABASE_URL: NO_POSTGRES },
    { SEGNO_DATABASE_URL: url },
  );

  expect(output).toContain("status 200");
}, 20_000);

test("the server starts without a keyring and serves the complete board", async () => {
  const { url } = await postgres.createDatabase();
  const server = await startServer({
    SEGNO_TOKEN: TOKEN,
    SEGNO_DATABASE_URL: url,
  });

  try {
    const board = await fetch(`${server.url}/board.js`);

    expect(board.status).toBe(200);
    expect(await board.text()).toContain("(trial, not live)");
  } finally {
    await server.stop();
  }
}, 20_000);

test("a server that cannot start names the setting to check", async () => {
  const { url } = await postgres.createDatabase();
  using other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const valid = {
    SEGNO_TOKEN: TOKEN,
    SEGNO_DATABASE_URL: url,
    SEGNO_PORT: "0",
  };

  for (const [env, setting] of [
    [{ SEGNO_DATABASE_URL: url }, "SEGNO_TOKEN"],
    [{ ...valid, SEGNO_DATABASE_URL: NO_POSTGRES }, "SEGNO_DATABASE_URL"],
    [{ ...valid, SEGNO_PORT: String(other.port) }, "SEGNO_PORT"],
    [{ ...valid, SEGNO_HOST: "host.invalid" }, "SEGNO_HOST"],
  ] as const) {
    const { exitCode, stdout, stderr } = await runSegno(["serve"], env);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(setting);
    expect(stdout + stderr).not.toContain("database-password");
    expect(stdout + stderr).not.toMatch(/^\s+at .+:\d+/m);
  }
}, 30_000);
