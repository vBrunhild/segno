import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const MAX_CHARACTERS = 30_000;
const CONFIG = join(import.meta.dir, "config.nu");

const which = (name: string) => {
  const path = Bun.which(name);
  if (path === null) throw new Error(`The program "${name}" is not installed`);

  return realpathSync(path);
};

const BWRAP = which("bwrap");
const COREUTILS = dirname(which("ls"));

/** Both shells get the same programs. Each one can also start the other. */
const BIN = mkdtempSync(join(tmpdir(), "bench-bin-"));
for (const name of [
  "bash",
  "nu",
  "git",
  "jq",
  "gawk",
  "sed",
  "grep",
  "find",
  "xargs",
  "diff",
  "rg",
])
  symlinkSync(which(name), join(BIN, name));
symlinkSync(which("gawk"), join(BIN, "awk"));
process.on("exit", () => rmSync(BIN, { recursive: true }));

const rules = (shell: string) => [
  "Runs a command with " + shell + " in your VM.",
  "Each command starts in the directory of your checkout. A \x60cd\x60 or a variable does not stay for the next command.",
  "The time limit is 120 seconds. If \x60exitCode\x60 is null, the time limit stopped the command.",
  "You get only the last " +
    MAX_CHARACTERS +
    " characters of the output. Write a long output to a file and search in it.",
];

export const shells = {
  bash: {
    tool: "bash",
    argv: ["bash", "-c"],
    description: rules("bash").join("\n"),
  },
  /** Only the program and its name change. */
  nu: {
    tool: "nu",
    argv: ["nu", "--no-config-file", "-c"],
    description: rules("Nushell (nu)").join("\n"),
  },
  /** The output is NUON, errors are plain, and the description has hints. */
  "nu-tuned": {
    tool: "nu",
    argv: ["nu", "--config", CONFIG, "--error-style", "plain", "-c"],
    description: [
      ...rules("Nushell " + "0.117 (nu)"),
      "This is not bash: there is no \x60&&\x60, heredoc, \x60$(...)\x60, \x60> file\x60 or \x602>&1\x60. Use \x60;\x60, raw strings \x60r#'...'#\x60, \x60(...)\x60, \x60| save -f file\x60 and \x60o+e>|\x60.",
      "Only the last expression is printed. Use \x60print\x60 for earlier ones. Tables are printed as NUON.",
      "\x60open\x60 parses JSON, CSV, TOML and YAML. Use \x60open --raw\x60 for text. \x60bash x.sh | complete\x60 gives stdout, stderr and exit_code.",
      "Find files with \x60glob **/*.ts --exclude [**/node_modules/**]\x60. Edit text with \x60open --raw f | str replace -ar 'regex' 'new' | save -f f\x60.",
    ].join("\n"),
  },
} as const;
export type Shell = keyof typeof shells;

export async function runCommand(
  shell: Shell,
  directory: string,
  command: string,
) {
  const start = performance.now();
  const child = Bun.spawn(
    [
      BWRAP,
      "--unshare-all",
      "--die-with-parent",
      "--clearenv",
      "--ro-bind",
      "/nix",
      "/nix",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      BIN,
      "/tools",
      "--ro-bind",
      CONFIG,
      "/tmp/config.nu",
      "--bind",
      directory,
      "/work",
      "--chdir",
      "/work",
      "--symlink",
      "/tools/bash",
      "/bin/sh",
      "--symlink",
      join(COREUTILS, "env"),
      "/usr/bin/env",
      "--setenv",
      "PATH",
      "/tools:" + COREUTILS,
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "LANG",
      "C.UTF-8",
      ...shells[shell].argv.map((part) =>
        part === CONFIG ? "/tmp/config.nu" : part,
      ),
      command,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  let output = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream)
      output += decoder.decode(chunk, { stream: true });
  };
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, 120_000);
  await Promise.all([read(child.stdout), read(child.stderr), child.exited]);
  clearTimeout(timer);

  const end = output.slice(-MAX_CHARACTERS);
  return {
    exitCode: expired ? null : child.exitCode,
    output: end,
    omittedBytes: Buffer.byteLength(output) - Buffer.byteLength(end),
    milliseconds: performance.now() - start,
  };
}
