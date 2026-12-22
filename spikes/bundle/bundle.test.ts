/** Spike 2: a bundle runs as its own process, without the repository or node_modules. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repository = join(import.meta.dir, "../..");
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "segno-bundle-"));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

async function bundle(entrypoint: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    minify: { whitespace: true },
  });
  expect(result.outputs).toHaveLength(1);
  return result.outputs[0]!.text();
}

async function runBundle(name: string, code: string, args: string[]) {
  await Bun.write(join(directory, name), code);
  const child = Bun.spawn([process.execPath, "--no-install", name, ...args], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("runs a workflow whose agent uses tools", async () => {
  await mkdir(join(directory, "workspace"));
  const result = await runBundle(
    "entry.js",
    await bundle(join(import.meta.dir, "entry.ts")),
    ["run.sqlite", "workspace"],
  );
  expect(result).toMatchObject({ stderr: "", exitCode: 0 });
  expect(result.stdout).toContain("done");
  expect(await Bun.file(join(directory, "workspace/note.txt")).text()).toBe(
    "from the agent",
  );
});

test("contains the lazily loaded code of a real provider", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname);
      return Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "reached the server",
          },
        },
        { status: 400 },
      );
    },
  });
  try {
    const result = await runBundle(
      "provider.js",
      await bundle(join(import.meta.dir, "provider.ts")),
      [server.url.origin],
    );
    expect(result).toMatchObject({ stderr: "", exitCode: 0 });
    expect(result.stdout).toContain("reached the server");
    expect(paths).toEqual(["/v1/messages"]);
  } finally {
    await server.stop(true);
  }
});

test("has the same hash for the same source, also from another directory", async () => {
  const sha256 = (code: string) =>
    new Bun.CryptoHasher("sha256").update(code).digest("hex");
  const copy = join(directory, "copy");
  await cp(import.meta.dir, join(copy, "spikes/bundle"), { recursive: true });
  await cp(join(repository, "package.json"), join(copy, "package.json"));
  await cp(join(repository, "tsconfig.json"), join(copy, "tsconfig.json"));
  await symlink(join(repository, "node_modules"), join(copy, "node_modules"));

  const first = sha256(await bundle(join(import.meta.dir, "entry.ts")));
  expect(sha256(await bundle(join(import.meta.dir, "entry.ts")))).toBe(first);
  expect(sha256(await bundle(join(copy, "spikes/bundle/entry.ts")))).toBe(
    first,
  );
});
