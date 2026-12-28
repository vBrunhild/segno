import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The program and its first arguments. */
export const SEGNO = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../cli/main.ts"),
];

/** Starts the program `segno` without the settings and the `.env` of the owner. */
export async function runSegno(
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "segno-cli-"));

  try {
    const segno = Bun.spawn([...SEGNO, ...args], {
      cwd: home,
      env: {
        PATH: process.env["PATH"],
        LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"],
        HOME: home,
        ...env,
      },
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
