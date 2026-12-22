/** Starts a Postgres server in a temporary directory, with the tables for run state. */
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunTables } from "./tables.ts";

export async function startTemporaryPostgres() {
  const directory = await mkdtemp(join(tmpdir(), "segno-pg-"));
  const data = join(directory, "data");
  await Bun.$`initdb -D ${data} --username=segno --auth=trust --encoding=UTF8 --no-sync`.quiet();
  const server = Bun.spawn(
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
    {
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  while (
    (await Bun.$`pg_isready -h ${directory}`.quiet().nothrow()).exitCode !== 0
  ) {
    if (server.exitCode !== null) throw new Error("postgres stopped");
    await Bun.sleep(50);
  }
  const options = {
    adapter: "postgres",
    path: join(directory, ".s.PGSQL.5432"),
    username: "segno",
    database: "postgres",
  } as const satisfies SQL.Options;
  const admin = new SQL({ ...options, max: 1 });
  await createRunTables(admin);
  const stop = async () => {
    await admin.close();
    server.kill("SIGINT");
    await server.exited;
    await rm(directory, { recursive: true, force: true });
  };
  return { options, admin, stop };
}
