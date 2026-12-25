/** Runs the program of a VM without a VM. */
import { join } from "node:path";

export function startGuestProgram(directory: string) {
  const socket = join(directory, "guest.sock");
  const program = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../vm/guest-program.ts")],
    { env: { ...process.env, SEGNO_GUEST_SOCKET: socket } },
  );

  return {
    socket,
    stop: () => {
      program.kill("SIGKILL");
      return program.exited;
    },
  };
}
