/** A local server in the place of Radius. It answers with the hand-written solutions. */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tasks } from "./tasks.ts";

const OUT = join(tmpdir(), "bench-fake-results.jsonl");

const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const {
      context: { messages },
    } = (await request.json()) as any;
    const task = tasks.find(
      ({ prompt }) => prompt === messages[1].content[0].text,
    )!;
    const tool = messages[0].toolsAdded[0].name as "bash" | "nu";
    const last = messages.at(-1);
    const call =
      last.role === "toolResult"
        ? {
            name: "answer",
            arguments: { text: JSON.parse(last.content[0].text).output },
          }
        : { name: tool, arguments: { command: task.reference[tool] } };
    const events = [
      {
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { id: crypto.randomUUID(), ...call },
      },
      {
        type: "done",
        reason: "toolUse",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.001 },
        },
      },
    ];
    return new Response(
      events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
    );
  },
});
const run = async (extra: string[]) => {
  const child = Bun.spawn(
    [
      "bun",
      "bench.ts",
      "--models",
      "fake",
      "--url",
      server.url.href,
      "--out",
      OUT,
      ...extra,
    ],
    {
      cwd: import.meta.dir,
      env: { ...process.env, SEGNO_RADIUS_API_KEY: "fake" },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  await child.exited;
};
await run(["--runs", "1", "--max-cost", "1"]);
await run(["--runs", "1", "--max-cost", "0.01"]);
await server.stop(true);
rmSync(OUT, { force: true });
