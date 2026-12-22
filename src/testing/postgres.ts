import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 5432;
const USER = "segno";

export type TestDatabase = {
  readonly path: string;
  readonly username: string;
  readonly database: string;
};

/** Starts an empty Postgres that listens only on a socket in a temporary directory. */
export async function startPostgres() {
  const directory = await mkdtemp(join(tmpdir(), "segno-"));
  const data = join(directory, "data");

  await Bun.$`initdb --auth=trust --no-sync --username=${USER} -D ${data}`.quiet();

  const server = Bun.spawn(
    [
      "postgres",
      "-D",
      data,
      "-k",
      directory,
      "-p",
      String(PORT),
      "-c",
      "listen_addresses=",
      "-c",
      "fsync=off",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );

  const stop = async () => {
    server.kill("SIGINT");
    await server.exited;
    await rm(directory, { recursive: true, force: true });
  };

  const deadline = Date.now() + 10_000;
  while (
    (await Bun.$`pg_isready -h ${directory} -p ${PORT}`.quiet().nothrow())
      .exitCode !== 0
  ) {
    if (Date.now() > deadline || server.exitCode !== null) {
      await stop();
      throw new Error("The test Postgres did not start");
    }

    await Bun.sleep(50);
  }

  const path = join(directory, `.s.PGSQL.${PORT}`);

  return {
    stop,
    createDatabase: async (): Promise<TestDatabase> => {
      const database = `test_${crypto.randomUUID().replaceAll("-", "")}`;

      const admin = new SQL({
        adapter: "postgres",
        path,
        username: USER,
        database: "postgres",
        max: 1,
      });

      await admin.unsafe(`CREATE DATABASE ${database}`);
      await admin.close();

      return { path, username: USER, database };
    },
  };
}
