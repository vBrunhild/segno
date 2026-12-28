import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The program and its first arguments. */
export const SEGNO = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../cli/main.ts"),
];

const programEnv = {
  PATH: process.env["PATH"],
  LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"],
};

/** Starts the program `segno` without the settings and the `.env` of the owner. */
export async function runSegno(
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "segno-cli-"));

  try {
    const segno = Bun.spawn([...SEGNO, ...args], {
      cwd: home,
      env: { ...programEnv, HOME: home, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      segno.exited,
      new Response(segno.stdout).text(),
      new Response(segno.stderr).text(),
    ]);

    return { exitCode, stdout, stderr };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Starts `segno serve` on a free port. Without `segno-vmd`, no run can use a VM. */
export async function startServer(env: Record<string, string>) {
  const home = await mkdtemp(join(tmpdir(), "segno-server-"));
  const server = Bun.spawn([...SEGNO, "serve"], {
    cwd: home,
    env: {
      ...programEnv,
      HOME: home,
      SEGNO_PORT: "0",
      SEGNO_VMD_SOCKET: join(home, "no-segno-vmd.sock"),
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const stop = async () => {
    server.kill();
    await server.exited;
    await rm(home, { recursive: true, force: true });
  };

  const listening = Promise.withResolvers<string>();
  const readOutput = async () => {
    const decoder = new TextDecoder();
    let output = "";

    // Reads to the end, because a full pipe would stop the server.
    for await (const data of server.stdout) {
      output += decoder.decode(data, { stream: true });
      const url = /Listening on (http:\S+)/.exec(output)?.[1];
      if (url !== undefined) listening.resolve(url);
    }
    listening.reject(new Error(`The server did not start:\n${output}`));
  };
  void readOutput();

  try {
    return { url: await listening.promise, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
