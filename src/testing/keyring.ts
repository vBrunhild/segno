/** Runs programs with a real keyring that is not the keyring of the owner. */
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

interface Answer {
  readonly prompt: string;
  readonly text: string;
}

const START_KEYRING = {
  unlocked: "printf test-password | gnome-keyring-daemon --unlock",
  locked: "gnome-keyring-daemon --start",
};

/** The option of D-Bus is necessary because NixOS has no session.conf in /etc. */
async function dbusSettings() {
  const program = Bun.which("dbus-run-session");
  if (program === null) throw new Error("dbus-run-session is not on the PATH");

  return join(dirname(await realpath(program)), "../share/dbus-1/session.conf");
}

/** Gives each answer when its prompt appears. Two sessions with one `home` have the same keyring. */
export async function runInKeyringSession(
  command: ReadonlyArray<string>,
  options: {
    readonly home: string;
    readonly keyring: keyof typeof START_KEYRING;
    readonly answers?: ReadonlyArray<Answer>;
    readonly env?: Record<string, string>;
  },
) {
  const { home, keyring, answers = [], env = {} } = options;
  const runtime = join(home, "runtime");
  await mkdir(runtime, { recursive: true, mode: 0o700 });

  const decoder = new TextDecoder();
  const waiting = [...answers];
  let output = "";
  let unread = "";

  const session = Bun.spawn(
    [
      "dbus-run-session",
      `--config-file=${await dbusSettings()}`,
      "sh",
      "-c",
      `${START_KEYRING[keyring]} --components=secrets > /dev/null 2>&1; exec "$@"`,
      "sh",
      ...command,
    ],
    {
      cwd: home,
      env: {
        PATH: process.env["PATH"],
        LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"],
        HOME: home,
        XDG_RUNTIME_DIR: runtime,
        ...env,
      },
      terminal: {
        cols: 200,
        data: (terminal, data) => {
          const text = decoder.decode(data, { stream: true });
          output += text;
          unread += text;

          const [answer] = waiting;
          if (answer === undefined || !unread.includes(answer.prompt)) return;

          waiting.shift();
          unread = "";
          terminal.write(`${answer.text}\r`);
        },
      },
    },
  );
  const exitCode = await session.exited;
  session.terminal?.close();

  return { exitCode, output };
}
