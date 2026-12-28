/** Finds errors in the structure and the types of a workflow, without a run. */
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";
import { buildWorkflow, segnoDirectory } from "../build-workflow.ts";

export class TypesWrong extends Schema.TaggedError<
  TypesWrong,
  { readonly brand: unique symbol }
>()("TypesWrong", { workflow: Schema.String }) {}

const PACKAGES = ["effect", "@effect/platform-bun", "@effect/sql-pg"];

/** An editor finds this file from each directory in `repositories`. */
const writeTypeSettings = Effect.fn("writeTypeSettings")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const segno = path.resolve(import.meta.dir, "../..");
  const packages = path.join(segno, "node_modules");
  const file = path.join(yield* segnoDirectory, "tsconfig.json");

  // For a target of `paths`, TypeScript does not read the `exports` of a package.
  const pathsOf = (name: string) => {
    const types = path.join(packages, name, "dist");

    return [
      [name, [`${types}/index.d.ts`]],
      [`${name}/*`, [`${types}/*.d.ts`, `${types}/*/index.d.ts`]],
    ] as const;
  };

  const settings = {
    extends: path.join(segno, "tsconfig.json"),
    compilerOptions: {
      paths: {
        segno: [path.join(segno, "src/index.ts")],
        ...Object.fromEntries(PACKAGES.flatMap((name) => pathsOf(name))),
      },
      typeRoots: [path.join(packages, "@types")],

      // These rules are about style and must not stop a deploy.
      noUnusedLocals: false,
      noUnusedParameters: false,
      noPropertyAccessFromIndexSignature: false,
    },
  };
  yield* fs.writeFileString(file, JSON.stringify(settings, null, 2));

  return file;
});

/** Prints the type errors to the terminal. */
const checkTypes = Effect.fn("checkTypes")(function* (
  workflow: string,
  main: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const settings = yield* writeTypeSettings();
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: "segno-check-",
  });
  const project = path.join(directory, "tsconfig.json");

  // From the path of a symlink, TypeScript does not find the packages of the repository.
  const realMain = yield* fs.realPath(main);
  yield* fs.writeFileString(
    project,
    JSON.stringify({ extends: settings, files: [realMain] }),
  );

  const check = yield* ChildProcess.make(
    process.execPath,
    // Without the flag, Bun runs a script `check` of the repository instead.
    ["check", "--no-script", "-p", project],
    {
      cwd: path.dirname(realMain),
      extendEnv: true,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (Number(yield* check.exitCode) !== 0)
    return yield* new TypesWrong({ workflow });
}, Effect.scoped);

export const checkWorkflow = Effect.fn("checkWorkflow")(function* (
  name: string,
) {
  const built = yield* buildWorkflow(name);
  yield* checkTypes(built.name, built.main);

  return built;
});
