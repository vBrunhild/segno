import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Fiber, Option } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGuestProgram } from "../testing/guest.ts";
import { connectGuest } from "./guest-client.ts";
import { GUEST_PORT } from "./guest.ts";

const directory = mkdtempSync(join(tmpdir(), "segno-guest-"));
const vsock = join(directory, "vsock.sock");

/** Does the same handshake as the vsock device of Firecracker. */
const firecracker = createServer((client) => {
  client.on("error", () => client.destroy());
  client.once("data", (data) => {
    const guest = connect(program.socket);
    guest.on("error", () => client.destroy());
    guest.once("connect", () => {
      if (data.toString() !== `CONNECT ${GUEST_PORT}\n`)
        return client.destroy();

      client.write("OK 5000\n");
      client.pipe(guest);
      guest.pipe(client);
    });
  });
});

let program: ReturnType<typeof startGuestProgram>;

beforeAll(() => {
  firecracker.listen(vsock);
  program = startGuestProgram(directory);
});

afterAll(async () => {
  await program.stop();
  firecracker.close();
  rmSync(directory, { recursive: true });
});

type GuestClient = Effect.Success<ReturnType<typeof connectGuest>>;

const withGuest = <A, E>(use: (guest: GuestClient) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    connectGuest(vsock).pipe(
      Effect.flatMap((guest) => use(guest)),
      Effect.scoped,
    ),
  );

const run = (command: string, timeoutSeconds = 10) =>
  withGuest((guest) =>
    guest.runCommand({ command, directory, timeoutSeconds }),
  );

test("returns the output and the exit code of a command", async () => {
  const result = await run("pwd; echo problem >&2; exit 3");

  expect(result.exitCode).toBe(3);
  expect(result.output).toContain(directory);
  expect(result.output).toContain("problem");
  expect(result.omittedBytes).toBe(0);
});

test("a VM that is silent for 12 seconds is not lost", async () => {
  const result = await withGuest((guest) =>
    Effect.gen(function* () {
      const command = yield* guest
        .runCommand({
          command: "sleep 1; echo end",
          directory,
          timeoutSeconds: 30,
        })
        .pipe(Effect.forkChild);
      yield* Effect.sleep("200 millis");

      program.pause();
      yield* Effect.sleep("12 seconds");
      program.resume();

      return yield* Fiber.join(command);
    }),
  );

  expect(result.output).toBe("end\n");
}, 20_000);

test("keeps the end of a long output", async () => {
  const result = await run("head -c 1000000 /dev/zero | tr '\\0' x; echo end");

  expect(result.output.endsWith("xend\n")).toBe(true);
  expect(result.output.length + result.omittedBytes).toBe(1_000_004);
  expect(result.omittedBytes).toBeGreaterThan(0);
});

test("stops a command and its children at the time limit", async () => {
  const file = join(directory, "timeout");
  const result = await run(
    `(while true; do echo x >> ${file}; sleep 0.02; done) & echo started; wait`,
    0.3,
  );
  expect(result).toEqual({
    exitCode: null,
    output: "started\n",
    omittedBytes: 0,
  });

  await Bun.sleep(100);
  const size = readFileSync(file).length;
  await Bun.sleep(200);
  expect(readFileSync(file).length).toBe(size);
});

test("stops a command when the worker cancels the request", async () => {
  const file = join(directory, "cancelled");

  await withGuest((guest) =>
    Effect.gen(function* () {
      const request = yield* guest
        .runCommand({
          command: `while true; do echo x >> ${file}; sleep 0.02; done`,
          directory,
          timeoutSeconds: 30,
        })
        .pipe(Effect.forkChild);

      while (!existsSync(file)) yield* Effect.sleep("20 millis");
      yield* Fiber.interrupt(request);
      yield* Effect.sleep("200 millis");

      const size = readFileSync(file).length;
      yield* Effect.sleep("200 millis");
      expect(readFileSync(file).length).toBe(size);
    }),
  );
});

test("writes and reads the same bytes", async () => {
  const path = join(directory, "new", "file.bin");
  const content = new Uint8Array([0, 255, 10, 13, 128]);

  const read = await withGuest((guest) =>
    guest
      .writeFile({ path, content })
      .pipe(
        Effect.andThen(guest.sync()),
        Effect.andThen(guest.readFile({ path })),
      ),
  );
  expect(Array.from(read)).toEqual(Array.from(content));
});

test("reports a file that does not exist", async () => {
  const path = join(directory, "missing");
  const error = await withGuest((guest) =>
    guest.readFile({ path }).pipe(Effect.flip),
  );

  expect(error).toMatchObject({ _tag: "GuestFileError", path });
});

test("does not wait for a program in the background", async () => {
  const result = await run("sleep 5 & echo started", 4);

  expect(result).toEqual({
    exitCode: 0,
    output: "started\n",
    omittedBytes: 0,
  });
});

test("waits when the VM accepts connections before the program listens", async () => {
  const startingVsock = join(directory, "starting.sock");
  let refused = 0;
  const starting = createServer((client) => {
    client.on("error", () => client.destroy());
    if (refused === 3) {
      firecracker.emit("connection", client);
      return;
    }

    client.once("data", () => {
      refused += 1;
      client.end("OK 5000\n");
    });
  });
  starting.listen(startingVsock);

  try {
    const result = await Effect.runPromise(
      connectGuest(startingVsock).pipe(
        Effect.flatMap((guest) =>
          guest.runCommand({
            command: "echo ready",
            directory,
            timeoutSeconds: 5,
          }),
        ),
        Effect.scoped,
        Effect.timeout("4 seconds"),
      ),
    );

    expect(refused).toBe(3);
    expect(result.output).toBe("ready\n");
  } finally {
    starting.close();
  }
});

test("stops waiting for a VM that never answers", async () => {
  const silentVsock = join(directory, "silent.sock");
  const silent = createServer((client) => {
    client.on("error", () => client.destroy());
  });
  silent.listen(silentVsock);

  try {
    const result = await Effect.runPromise(
      connectGuest(silentVsock).pipe(
        Effect.scoped,
        Effect.timeoutOption("300 millis"),
      ),
    );

    expect(Option.isNone(result)).toBe(true);
  } finally {
    silent.close();
  }
}, 3000);
