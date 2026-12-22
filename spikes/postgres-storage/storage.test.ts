/** Spike 1: pi-durable keeps the state of a run in Postgres. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  type EntryId,
  Harness,
  ROOT_CONVERSATION_ID,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStorage, RunLocked } from "./storage.ts";
import { createRunTables } from "./tables.ts";

let directory: string;
let server: Bun.Subprocess;
let options: SQL.Options;
let admin: SQL;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "segno-pg-"));
  const data = join(directory, "data");
  await Bun.$`initdb -D ${data} --username=segno --auth=trust --encoding=UTF8 --no-sync`.quiet();
  server = Bun.spawn(
    [
      "postgres",
      "-D",
      data,
      "-k",
      directory,
      "-c",
      "listen_addresses=",
      "-c",
      "fsync=off",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  while (
    (await Bun.$`pg_isready -h ${directory}`.quiet().nothrow()).exitCode !== 0
  ) {
    if (server.exitCode !== null) throw new Error("postgres stopped");
    await Bun.sleep(50);
  }
  options = {
    adapter: "postgres",
    path: join(directory, ".s.PGSQL.5432"),
    username: "segno",
    database: "postgres",
  };
  admin = new SQL({ ...options, max: 1 });
  await createRunTables(admin);
}, 30_000);

afterAll(async () => {
  await admin?.close();
  server?.kill("SIGINT");
  await server?.exited;
  await rm(directory, { recursive: true, force: true });
});

const newRunId = () => crypto.randomUUID();
const conversation: StorageWrite = {
  type: "conversation",
  value: { id: ROOT_CONVERSATION_ID },
};
const entry = (
  id: number,
  data: string | Record<string, string>,
): StorageWrite => ({
  type: "entry",
  value: {
    id: id as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: "test",
    data,
  },
});

registerStorageConformance(
  { describe, expect, it },
  "PostgresStorage",
  async (use) => {
    const storage = await PostgresStorage.open(options, newRunId());
    try {
      await use(storage);
    } finally {
      await storage.close();
    }
  },
);

describe("PostgresStorage", () => {
  it("keeps null characters, lone surrogates and the order of keys", async () => {
    const storage = await PostgresStorage.open(options, newRunId());
    const data = { zebra: "null \0 character", apple: "lone \ud800 surrogate" };
    await storage.commit([[conversation, entry(10, data)]], () => {});
    const stored = await storage.entry(10 as EntryId, context);
    expect(JSON.stringify(stored?.entry.data)).toBe(JSON.stringify(data));
    await storage.close();
  });

  it("keeps two runs separate", async () => {
    const [first, second] = await Promise.all([
      PostgresStorage.open(options, newRunId()),
      PostgresStorage.open(options, newRunId()),
    ]);
    await first.commit([[conversation, entry(10, "first")]], () => {});
    await second.commit([[conversation, entry(10, "second")]], () => {});
    expect((await first.entry(10 as EntryId, context))?.entry.data).toBe(
      "first",
    );
    expect((await second.entry(10 as EntryId, context))?.entry.data).toBe(
      "second",
    );
    await Promise.all([first.close(), second.close()]);
  });

  it("lets one worker open a run at a time", async () => {
    const runId = newRunId();
    const first = await PostgresStorage.open(options, runId);
    await expect(PostgresStorage.open(options, runId)).rejects.toBeInstanceOf(
      RunLocked,
    );
    await first.close();
    await (await PostgresStorage.open(options, runId)).close();
  });

  it("refuses reads and writes after the connection with the lock is lost", async () => {
    const runId = newRunId();
    const lost = await PostgresStorage.open(options, runId);
    await lost.commit([[conversation]], () => {});
    await admin`SELECT pg_terminate_backend(pid, 5000) FROM pg_locks WHERE locktype = 'advisory'`;

    // Before and after another worker takes the run.
    await expect(
      lost.commit([[entry(10, "lost")]], () => {}),
    ).rejects.toThrow();
    const next = await PostgresStorage.open(options, runId);
    await expect(
      lost.commit([[entry(10, "lost")]], () => {}),
    ).rejects.toThrow();
    await expect(lost.conversation(ROOT_CONVERSATION_ID)).rejects.toThrow();
    expect(await next.entry(10 as EntryId, context)).toBeUndefined();
    await lost.close();
    await next.close();
  });

  it("continues a conversation in a new harness", async () => {
    const runId = newRunId();
    const ask = async (prompt: string) => {
      const faux = fauxProvider();
      faux.setResponses([
        (request) =>
          fauxAssistantMessage(
            `saw ${JSON.stringify(request.messages).split('"role":"user"').length - 1} prompts`,
          ),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harness = await Harness.open(
        await PostgresStorage.open(options, runId),
        { models, registry: createRegistry() },
        context,
      );
      const root = await harness.root(context, {
        agent: {
          model: {
            provider: faux.getModel().provider,
            modelId: faux.getModel().id,
          },
        },
      });
      const settled = await (
        await root.submit({ type: "input", content: prompt }, context)
      ).wait(context);
      expect(settled.status).toBe("done");
      await harness.close(context);
    };
    await ask("first");
    await ask("second");
    const rows =
      await admin`SELECT record::text FROM runs_v1.entries WHERE run_id = ${runId} AND record->>'kind' = 'pi.assistant' ORDER BY id`;
    expect(
      rows.map(
        (row: { record: string }) => row.record.match(/saw \d prompts/)?.[0],
      ),
    ).toEqual(["saw 1 prompts", "saw 2 prompts"]);
  });
});
