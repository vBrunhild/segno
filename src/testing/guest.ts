/** Runs the program of a VM without a VM. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function startGuestProgram(directory: string) {
  const socket = join(directory, "guest.sock");
  const programs = join(directory, "programs");
  mkdirSync(programs);
  // The real one waits for all disks of the host, which can take many seconds.
  writeFileSync(join(programs, "sync"), "#!/bin/sh\n", { mode: 0o755 });

  const program = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../vm/guest-program.ts")],
    {
      env: {
        ...process.env,
        PATH: `${programs}:${process.env["PATH"]}`,
        SEGNO_GUEST_SOCKET: socket,
      },
    },
  );

  return {
    socket,
    pause: () => program.kill("SIGSTOP"),
    resume: () => program.kill("SIGCONT"),
    stop: () => {
      program.kill("SIGKILL");
      return program.exited;
    },
  };
}
