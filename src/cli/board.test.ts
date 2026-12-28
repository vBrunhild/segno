import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno, startServer } from "../testing/cli.ts";
import { startPostgres } from "../testing/postgres.ts";

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "segno-xdg-open-"));
  postgres = await startPostgres();
  const { url } = await postgres.createDatabase();
  server = await startServer({ SEGNO_TOKEN: TOKEN, SEGNO_DATABASE_URL: url });
});
afterAll(async () => {
  await server.stop();
  await postgres.stop();
  await rm(directory, { recursive: true, force: true });
});

/** The program replaces the browser of the owner. */
async function runBoard(xdgOpen: string) {
  const program = join(directory, "xdg-open");
  await Bun.write(program, `#!${Bun.which("bash")}\n${xdgOpen}\n`);
  await chmod(program, 0o755);

  return runSegno(["board"], {
    SEGNO_TOKEN: TOKEN,
    SEGNO_URL: server.url,
    PATH: `${directory}:${process.env["PATH"]}`,
  });
}

const linkIn = (text: string) => /http:\S+\/#code=[\w-]+/.exec(text)?.[0];

const signIn = (code: string | undefined) =>
  fetch(`${server.url}/board/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });

test("board opens a link that signs in", async () => {
  const saved = join(directory, "saved");

  const { exitCode, stdout, stderr } = await runBoard(
    `printf '%s\\n' "$#" "$1" "\${LD_LIBRARY_PATH-unset}" > '${saved}'`,
  );

  expect(exitCode).toBe(0);
  const link = linkIn(stdout);
  expect(link).toStartWith(`${server.url}/#code=`);
  expect(await Bun.file(saved).text()).toBe(`1\n${link}\nunset\n`);
  expect(stdout + stderr).not.toContain(TOKEN);
  expect(stdout).not.toContain("cannot start a browser");

  const code = link?.split("#code=")[1];
  const answer = await signIn(code);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(await answer.json()).toEqual({ token: TOKEN });
  expect((await signIn(code)).status).toBe(401);
});

test("without a browser, board shows the link", async () => {
  const { exitCode, stdout } = await runBoard("exit 3");

  expect(exitCode).toBe(0);
  expect(linkIn(stdout)).toBeDefined();
  expect(stdout).toContain("cannot start a browser");
});

test("board does not wait until the browser closes", async () => {
  const pidFile = join(directory, "pid");

  const { exitCode, stdout } = await runBoard(
    `echo $$ > '${pidFile}'; exec sleep 60`,
  );

  expect(exitCode).toBe(0);
  expect(stdout).not.toContain("cannot start a browser");
  // Throws if the browser does not run any more.
  process.kill(Number(await Bun.file(pidFile).text()), "SIGTERM");
}, 10_000);
