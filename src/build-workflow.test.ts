import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkflow } from "./build-workflow.ts";
import { describeBundle, workOf } from "./bundle-process.ts";

let home: string;
let repositories: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "segno-build-"));
  repositories = join(home, "segno", "repositories");
  await mkdir(repositories, { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        BunServices.layer.pipe(
          Layer.merge(
            ConfigProvider.layerAdd(
              ConfigProvider.fromUnknown({ XDG_DATA_HOME: home }),
              { asPrimary: true },
            ),
          ),
        ),
      ),
    ),
  );

const build = (name: string) => run(buildWorkflow(name));

const reasonOf = <A, E extends { readonly reason: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => ({
      tag: "_tag" in error ? error._tag : undefined,
      reason: error.reason,
    })),
  );

const buildFailure = (name: string) =>
  run(
    buildWorkflow(name).pipe(
      Effect.catchTag("ConfigError", (error) => Effect.die(error)),
      reasonOf,
    ),
  );

async function writeFiles(directory: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(directory, name), text);
}

/** The text of a `main.ts`. */
const workflow = (
  name: string,
  options: { readonly imports?: string; readonly description?: string } = {},
) => `
  import { Effect, Schema } from "effect";
  import { defineWorkflow } from "segno";
  ${options.imports ?? ""}

  export default defineWorkflow({
    name: "${name}",
    description: ${options.description ?? '"A test"'},
    input: Schema.Struct({ page: Schema.String }),
    output: Schema.Void,
    sameWork: ({ page }) => "page " + page,
    costLimit: 2,
    run: () => Effect.void,
  });
`;

test("a workflow imports from its repository, also behind a symlink", async () => {
  const checkout = join(home, "checkout");
  await writeFiles(checkout, {
    "shared/greeting.ts": 'export const greeting = "shared";',
    "node_modules/words/package.json":
      '{ "name": "words", "version": "1.0.0", "main": "index.js" }',
    "node_modules/words/index.js": 'exports.word = "package";',
    "workflows/Hello/local.ts": 'export const local = "local";',
    "workflows/Hello/prompt.md": "text",
    "workflows/Hello/main.ts": workflow("Hello", {
      imports: `
        import { word } from "words";
        import { greeting } from "../../shared/greeting.ts";
        import { local } from "./local.ts";
        import prompt from "./prompt.md" with { type: "text" };
      `,
      description: '[local, greeting, word, prompt].join(" ")',
    }),
    "workflows/Bye/main.ts": workflow("Bye", {
      imports: 'import { greeting } from "../../shared/greeting.ts";',
      description: "greeting",
    }),
  });
  await symlink(checkout, join(repositories, "linked"));

  const hello = await build("linked/Hello");
  const bye = await build("linked/Bye");

  expect(String(hello.name)).toBe("linked/Hello");
  expect(hello.description).toBe("local shared package text");
  expect(bye.description).toBe("shared");
});

test("a short name works while one repository has the workflow", async () => {
  await writeFiles(repositories, {
    "one/workflows/Hello/main.ts": workflow("Hello", { description: '"1"' }),
    "two/workflows/Hello/main.ts": workflow("Hello", { description: '"2"' }),
    "two/workflows/Other/main.ts": workflow("Other"),
    ".cache/workflows/Other/main.ts": workflow("Other"),
  });

  expect((await build("one/Hello")).description).toBe("1");
  expect((await build("two/Hello")).description).toBe("2");
  expect(String((await build("Other")).name)).toBe("two/Other");
  expect(await buildFailure("Hello")).toEqual({
    tag: "BuildFailed",
    reason: 'Several workflows are named "Hello": one/Hello, two/Hello',
  });
});

test("a name cannot leave the repositories", async () => {
  await writeFiles(home, {
    "segno/workflows/x/main.ts": workflow("x"),
    "segno/repositories/a/workflows/b/main.ts": workflow("b"),
    "segno/repositories/a/workflows/b/c/main.ts": workflow("c"),
  });

  for (const name of ["../x", "a/../b", "a/b/c", "..", "", "/", "a/"]) {
    const { tag, reason } = await buildFailure(name);

    expect(tag).toBe("BuildFailed");
    expect(reason).toContain(`No workflow "${name}"`);
  }
});

test("a repository cannot bring its own Effect", async () => {
  await writeFiles(join(repositories, "own"), {
    "node_modules/effect/package.json":
      '{ "name": "effect", "version": "0.0.1", "main": "index.js" }',
    "node_modules/effect/index.js": 'throw new Error("the wrong effect");',
    "workflows/Hello/main.ts": workflow("Hello"),
  });

  expect(String((await build("Hello")).name)).toBe("own/Hello");
});

test("the bundle checks an input", async () => {
  await writeFiles(repositories, {
    "one/workflows/Hello/main.ts": workflow("Hello", {
      imports: 'console.log("noise"); process.stdout.write("no newline");',
    }),
  });
  const { code } = await build("Hello");

  const accepted = await run(workOf(code, { page: "é" }));
  expect(accepted).toMatchObject({
    name: "one/Hello",
    workKey: "page é",
    costLimit: 2,
  });

  const refused = await run(reasonOf(workOf(code, { page: 1 })));
  expect(refused.tag).toBe("InvalidInput");
  expect(refused.reason).toContain("page");
});

test("only a change of the code changes the bundle", async () => {
  const code: Array<string> = [];
  for (const [comment, word] of [
    ["first", "a"],
    ["first", "a"],
    ["second", "a"],
    ["second", "b"],
  ]) {
    await writeFiles(join(repositories, "one"), {
      "shared.ts": `export const word = "${word}"; // ${comment}`,
      "workflows/Hello/main.ts": workflow("Hello", {
        imports: `import { word } from "../../shared.ts"; // ${comment}`,
        description: "word",
      }),
    });
    code.push((await build("Hello")).code);
  }

  const [first, again, otherComment, otherWord] = code;
  expect(again === first).toBe(true);
  expect(otherComment === first).toBe(true);
  expect(otherWord === first).toBe(false);
});

test("the bundle has no value of the environment", async () => {
  await writeFiles(repositories, {
    "one/workflows/Hello/main.ts": workflow("Hello", {
      description: 'process.env.SEGNO_TEST_SECRET ?? "no secret"',
    }),
  });

  process.env["SEGNO_TEST_SECRET"] = "a-secret-value";
  try {
    const { code, description } = await build("Hello");

    expect(code.includes("a-secret-value")).toBe(false);
    expect(description).toBe("no secret");
  } finally {
    delete process.env["SEGNO_TEST_SECRET"];
  }
});

test("a failed build names the problem", async () => {
  const files: Record<string, readonly [text: string, reason: string]> = {
    Syntax: ["export default {", "main.ts:1: "],
    UnknownPackage: [
      workflow("UnknownPackage", { imports: 'import "not-installed";' }),
      "not-installed",
    ],
    UnknownPath: [
      workflow("UnknownPath", { imports: 'import "effect/missing";' }),
      "effect/missing",
    ],
    Asset: [
      workflow("Asset", {
        imports: 'import image from "./image.png"; console.log(image);',
      }),
      "image",
    ],
    Renamed: [workflow("Hello"), '"one/Renamed"'],
  };
  await mkdir(join(repositories, "one/workflows/NoMain"), { recursive: true });
  await writeFiles(join(repositories, "one/workflows"), {
    "Asset/image.png": "an image",
  });

  expect((await buildFailure("Missing")).reason).toContain("Missing");
  expect((await buildFailure("one/NoMain")).reason).toContain("main.ts");

  for (const [name, [text, reason]] of Object.entries(files)) {
    await writeFiles(join(repositories, "one/workflows"), {
      [`${name}/main.ts`]: text,
    });
    const failure = await buildFailure(name);

    expect(failure.tag).toBe("BuildFailed");
    expect(failure.reason).toContain(reason);
  }
}, 20_000);

test("a workflow that does not load gives the reason", async () => {
  const files: Record<string, readonly [text: string, reason: string]> = {
    NoDefinition: [
      "export default { name: 'NoDefinition' };",
      "must be the result of defineWorkflow",
    ],
    Exit: ["process.exit(7); export default 1;", "exit code 7"],
    Throws: ['throw new Error("broken"); export default 1;', "broken"],
    Endless: ["for (;;) {} export default 1;", "10 seconds"],
  };

  for (const [name, [text, reason]] of Object.entries(files)) {
    await writeFiles(join(repositories, "one/workflows"), {
      [`${name}/main.ts`]: text,
    });
    const failure = await buildFailure(name);

    expect(failure.tag).toBe("BundleFailed");
    expect(failure.reason).toContain(reason);
  }
}, 30_000);

test("a workflow that stops before it reads a large input gives the reason", async () => {
  const input = Schema.Json.make("x".repeat(5_000_000));
  const failure = await run(reasonOf(workOf("process.exit(7)", input)));

  expect(failure.reason).toContain("exit code 7");
  expect(
    (await run(reasonOf(describeBundle("process.exit(7)")))).reason,
  ).toContain("exit code 7");
});
