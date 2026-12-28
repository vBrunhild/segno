import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSegno } from "../testing/cli.ts";

let home: string;
let repositories: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "segno-check-test-"));
  repositories = join(home, "segno", "repositories");
  await mkdir(repositories, { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const check = (name: string) =>
  runSegno(["check", name], { XDG_DATA_HOME: home });

async function writeFiles(directory: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(directory, name), text);
}

/** The text of a `main.ts`. The body of `run` is on line 11. */
const workflow = (
  body: string,
  imports = "",
) => `import { Effect, Schema } from "effect";
import { defineWorkflow } from "segno";
${imports.replaceAll("\n", " ")}

export default defineWorkflow({
  name: "Hello",
  description: "A test",
  input: Schema.Struct({ page: Schema.String }),
  output: Schema.String,
  sameWork: ({ page }) => page,
  run: (input) => ${body},
});
`;

const VALID = workflow("Effect.succeed(input.page)");

test("a workflow behind a symlink uses the types of Segno and its own packages", async () => {
  const checkout = join(home, "checkout");
  const files = {
    "shared/greeting.ts": 'export const greeting: string = "Hello";',
    "node_modules/words/package.json":
      '{ "name": "words", "version": "1.0.0", "main": "index.js", "types": "index.d.ts" }',
    "node_modules/words/index.js": 'exports.word = "package";',
    "node_modules/words/index.d.ts": "export const word: string;",
    "workflows/Hello/prompt.md": "text",
    "workflows/Hello/main.ts": workflow(
      "Effect.succeed([input.page, greeting, word, prompt].join())",
      `import { HttpClient } from "effect/http";
       import { word } from "words";
       import { greeting } from "../../shared/greeting.ts";
       import prompt from "./prompt.md" with { type: "text" };
       const unused = HttpClient.get;`,
    ),
    "workflows/Bye/main.ts": workflow(
      "Effect.succeed(greeting)",
      'import { greeting } from "../../shared/greeting.ts";',
    ).replace('"Hello"', '"Bye"'),
  };
  await writeFiles(checkout, files);
  await symlink(checkout, join(repositories, "linked"));

  for (const name of ["Hello", "Bye"])
    expect(await check(name)).toMatchObject({
      exitCode: 0,
      stdout: `linked/${name} has no errors\n`,
    });
}, 30_000);

test.each([
  ["a wrong output", workflow("Effect.succeed(1)"), "main.ts", 11],
  [
    "an input field that does not exist",
    workflow("Effect.succeed(input.title)"),
    "main.ts",
    11,
  ],
  [
    "an error in an imported file",
    workflow("Effect.succeed(local)", 'import { local } from "./local.ts";'),
    "local.ts",
    2,
  ],
])("%s stops the check", async (_, main, file, line) => {
  await writeFiles(join(repositories, "own/workflows/Hello"), {
    "main.ts": main,
    "local.ts": "\nexport const local: string = 1;",
  });

  const { exitCode, stdout, stderr } = await check("Hello");

  expect(exitCode).toBe(1);
  expect(stdout + stderr).toMatch(
    new RegExp(`${file.replace(".", "\\.")}[:(]${line}\\b`),
  );
  expect(stderr).toContain("own/Hello has type errors");
});

test("the settings and packages of the repository do not change the result", async () => {
  const marker = join(home, "script-ran");
  await writeFiles(join(repositories, "own"), {
    "package.json": JSON.stringify({ scripts: { check: `touch ${marker}` } }),
    "tsconfig.json": '{ "compilerOptions": { "types": ["missing"] } }',
    "node_modules/effect/package.json":
      '{ "name": "effect", "version": "1.0.0", "main": "index.js", "types": "index.d.ts" }',
    "node_modules/effect/index.js": "",
    "node_modules/effect/index.d.ts": "export {};",
    "workflows/Hello/main.ts": VALID,
  });

  expect(await check("Hello")).toMatchObject({
    exitCode: 0,
    stdout: "own/Hello has no errors\n",
  });
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("an error of the build has its reason and no stack trace", async () => {
  await writeFiles(join(repositories, "own/workflows/Wrong"), {
    "main.ts": "export default 1;",
  });

  const missing = await check("Missing");
  const wrong = await check("Wrong");

  expect(missing).toMatchObject({ exitCode: 1, stdout: "" });
  expect(missing.stderr).toContain('No workflow "Missing"');
  expect(wrong).toMatchObject({ exitCode: 1, stdout: "" });
  expect(wrong.stderr).toContain("defineWorkflow");
  expect(missing.stderr + wrong.stderr).not.toMatch(/^\s+at /m);
});

test("a short name of two repositories lists the full names", async () => {
  for (const repository of ["one", "two"])
    await writeFiles(join(repositories, repository, "workflows/Hello"), {
      "main.ts": VALID,
    });

  const { exitCode, stderr } = await check("Hello");

  expect(exitCode).toBe(1);
  expect(stderr).toContain("one/Hello, two/Hello");
});

test("an editor finds the types without settings in the repository", async () => {
  const directory = join(repositories, "own/workflows/Hello");
  await writeFiles(directory, { "main.ts": VALID });
  await check("Hello");

  const checkAsEditor = async () => {
    const bun = Bun.spawn(
      [process.execPath, "check", "--no-script", "main.ts"],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    );

    return {
      exitCode: await bun.exited,
      stdout: await new Response(bun.stdout).text(),
    };
  };
  expect((await checkAsEditor()).exitCode).toBe(0);

  await writeFiles(directory, { "main.ts": workflow("Effect.succeed(1)") });
  const wrong = await checkAsEditor();
  expect(wrong.exitCode).not.toBe(0);
  expect(wrong.stdout).toContain("main.ts");
});
