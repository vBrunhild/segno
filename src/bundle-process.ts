/** Starts the program of a bundle in its own process. */
import { Config, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { BundleFailed, InvalidInput } from "./api.ts";
import { type BundleMode, Description, Work } from "./bundle-answers.ts";

/** The namespace ends with the process, and the kernel then stops all commands in it. */
export const NAMESPACE = [
  "--user",
  "--map-current-user",
  "--pid",
  "--fork",
  "--kill-child",
];

/** The workflow can write without an end, and all of it would stay in memory. */
const MAX_ANSWER = 10_000_000;
const MAX_ERRORS = 100_000;
const MAX_REASON = 2_000;

/** The program and its arguments. The file with the code exists until the scope closes. */
export const bundleCommand = Effect.fn("bundleCommand")(function* (
  code: string | Uint8Array,
  mode: BundleMode,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: "segno-bundle-",
  });
  const file = path.join(directory, "bundle.js");
  yield* fs.writeFile(
    file,
    typeof code === "string" ? new TextEncoder().encode(code) : code,
  );

  return [
    "unshare",
    ...NAMESPACE,
    process.execPath,
    "--no-install",
    file,
    mode,
  ] as const;
});

const lastCharacters = <E, R>(
  output: Stream.Stream<Uint8Array, E, R>,
  count: number,
) =>
  output.pipe(
    Stream.decodeText,
    Stream.runFold(
      () => "",
      (kept, text) => (kept + text).slice(-count),
    ),
  );

/** Bun shows the lines before an error. In a bundle they are long and nobody can read them. */
const withoutCode = (errors: string) =>
  errors
    .split("\n")
    .filter((line) => !/^\s*\d+ \| /.test(line))
    .join("\n")
    .trim();

const askBundle = Effect.fn("askBundle")(
  function* <A>(
    code: string | Uint8Array,
    mode: "describe" | "work-key",
    question: string,
    schema: Schema.Codec<A, unknown>,
  ) {
    const { PATH, HOME } = yield* Config.all({
      PATH: Config.String("PATH"),
      HOME: Config.String("HOME"),
    }).pipe(Effect.orDie);

    const [program, ...args] = yield* bundleCommand(code, mode).pipe(
      Effect.orDie,
    );
    const bundle = yield* ChildProcess.make(program, args, {
      // Bun loads the file `.env` of its working directory.
      cwd: "/",
      env: { PATH, HOME },
      stdin: Stream.make(new TextEncoder().encode(question)),
      // unshare blocks SIGTERM while it waits.
      killSignal: "SIGKILL",
    });

    const { exitCode, stdout, stderr } = yield* Effect.all(
      {
        exitCode: bundle.exitCode,
        stdout: lastCharacters(bundle.stdout, MAX_ANSWER),
        stderr: lastCharacters(bundle.stderr, MAX_ERRORS).pipe(
          Effect.map((text) => withoutCode(text).slice(-MAX_REASON)),
        ),
      },
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0)
      return yield* new BundleFailed({
        reason: `The workflow stopped with exit code ${exitCode}\n${stderr}`,
      });

    const answer = stdout.trimEnd().split("\n").at(-1) ?? "";

    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      answer,
    ).pipe(
      Effect.mapError(
        (error) =>
          new BundleFailed({
            reason: `The workflow gave no valid answer: ${error.message}\n${stderr}`,
          }),
      ),
    );
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: "10 seconds",
    orElse: () =>
      Effect.fail(
        new BundleFailed({ reason: "The workflow did not load in 10 seconds" }),
      ),
  }),
  Effect.catchTag("PlatformError", (error) =>
    Effect.fail(new BundleFailed({ reason: error.message })),
  ),
);

export const describeBundle = (code: string | Uint8Array) =>
  askBundle(code, "describe", "", Description);

export const workOf = Effect.fn("workOf")(function* (
  code: string | Uint8Array,
  input: Schema.Json,
) {
  const work = yield* askBundle(code, "work-key", JSON.stringify(input), Work);
  if (work._tag === "Refused")
    return yield* new InvalidInput({
      workflow: work.name,
      reason: work.reason,
    });

  const { name, workKey, costLimit } = work;

  return { name, workKey, costLimit };
});
