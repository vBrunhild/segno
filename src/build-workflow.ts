/** Builds a workflow of a repository into one file. */
import { Config, Effect, FileSystem, Option, Path, Schema } from "effect";
import { dirname } from "node:path";
import { WorkflowName } from "./api.ts";
import { describeBundle } from "./bundle-process.ts";

export class BuildFailed extends Schema.TaggedError<
  BuildFailed,
  { readonly brand: unique symbol }
>()("BuildFailed", { reason: Schema.String }) {}

const dataHome = Config.String("XDG_DATA_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.local/share`)),
  ),
);

/** It contains the workflow repositories. */
export const segnoDirectory = dataHome.pipe(
  Config.map((directory) => `${directory}/segno`),
);

const decodeName = Schema.decodeUnknownOption(WorkflowName);

/** Accepts a name without its repository if only one repository has the workflow. */
const findWorkflow = Effect.fn("findWorkflow")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositories = path.join(yield* segnoDirectory, "repositories");

  const directoryOf = (fullName: WorkflowName) => {
    const [repository = "", workflow = ""] = fullName.split("/");

    return path.join(repositories, repository, "workflows", workflow);
  };

  const candidates = name.includes("/")
    ? [name]
    : (yield* fs
        .readDirectory(repositories)
        .pipe(Effect.orElseSucceed(() => []))).map(
        (repository) => `${repository}/${name}`,
      );

  const found = yield* Effect.filter(
    candidates.flatMap((candidate) => Option.toArray(decodeName(candidate))),
    (fullName) =>
      fs
        .exists(path.join(directoryOf(fullName), "main.ts"))
        .pipe(Effect.orElseSucceed(() => false)),
  );
  const [fullName, ...others] = found;
  if (fullName === undefined)
    return yield* new BuildFailed({
      reason: `No workflow "${name}": ${repositories}/<repository>/workflows/<Name>/main.ts does not exist`,
    });

  if (others.length > 0)
    return yield* new BuildFailed({
      reason: `Several workflows are named "${name}": ${found.toSorted().join(", ")}`,
    });

  return { fullName, main: path.join(directoryOf(fullName), "main.ts") };
});

/** The directory with `src` and `node_modules`. */
const SEGNO = `${dirname(import.meta.dir)}/`;

/** Two copies of Effect in one program do not work together. */
const packagesOfSegno: Bun.BunPlugin = {
  name: "packages of Segno",
  setup: (build) => {
    build.onResolve({ filter: /^segno$/ }, () => ({
      path: `${import.meta.dir}/index.ts`,
    }));

    build.onResolve(
      { filter: /^(effect|@effect\/platform-bun|@effect\/sql-pg)(\/|$)/ },
      ({ path, importer }) => {
        // Bun 1.4.5 drops names of the package `ws` if this also handles the imports in Segno.
        if (importer.startsWith(SEGNO)) return undefined;

        try {
          return { path: Bun.resolveSync(path, SEGNO) };
        } catch {
          throw new Error(`Segno has no module "${path}"`);
        }
      },
    );
  },
};

const ENTRYPOINT = "/segno/entrypoint.ts";

const messageOf = (error: unknown): string => {
  if (error instanceof AggregateError)
    return error.errors.map((each) => messageOf(each)).join("\n");

  if (error instanceof BuildMessage || error instanceof ResolveMessage) {
    const { message, position } = error;

    return position === null
      ? message
      : `${position.file}:${position.line}: ${message}`;
  }

  return String(error);
};

const bundle = Effect.fn("bundle")(function* (
  main: string,
  repository: string,
) {
  const { success, logs, outputs } = yield* Effect.tryPromise({
    try: () =>
      Bun.build({
        entrypoints: [ENTRYPOINT],
        files: {
          [ENTRYPOINT]: `
            import workflow from ${JSON.stringify(main)};
            import { runBundle } from ${JSON.stringify(`${import.meta.dir}/bundle-program.ts`)};
            runBundle(workflow, {
              repository: ${JSON.stringify(repository)},
              builtWith: ${JSON.stringify(Bun.version)},
            });
          `,
        },
        plugins: [packagesOfSegno],
        target: "bun",
        minify: { whitespace: true, syntax: false, identifiers: false },
        // With the annotations, the same source often gives another output.
        ignoreDCEAnnotations: true,
        // No value of the environment gets into the bundle.
        env: "disable",
        throw: false,
      }),
    catch: (error) => new BuildFailed({ reason: messageOf(error) }),
  });
  if (!success)
    return yield* new BuildFailed({
      reason: logs.map((log) => messageOf(log)).join("\n"),
    });

  const [program, ...others] = outputs;
  if (program === undefined || others.length > 0)
    return yield* new BuildFailed({
      reason: `A workflow must be one file, but the build also gave ${others.map(({ path }) => path).join(", ")}. Import text files with { type: "text" }.`,
    });

  return yield* Effect.promise(() => program.text());
});

export const buildWorkflow = Effect.fn("buildWorkflow")(function* (
  name: string,
) {
  const { fullName, main } = yield* findWorkflow(name);
  const [repository = ""] = fullName.split("/");

  const code = yield* bundle(main, repository);

  const described = yield* describeBundle(code);
  if (described.name !== fullName)
    return yield* new BuildFailed({
      reason: `The directory is for "${fullName}", but defineWorkflow has the name of "${described.name}"`,
    });

  return { ...described, code, main };
});
