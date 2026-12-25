import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Fiber, type FileSystem, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGuestProgram } from "../testing/guest.ts";
import { refusal, startFakeVmd } from "../testing/vmd.ts";
import { startVm } from "./vm.ts";
import { deleteVm, ImageId, VmId } from "./vmd.ts";

const IMAGE = ImageId.make(`sha256:${"a".repeat(64)}`);
const OTHER_IMAGE = ImageId.make(`sha256:${"b".repeat(64)}`);
const VM = VmId.make("run-1");
const IN_USE = refusal("vm_already_running");

let directory: string;
let program: ReturnType<typeof startGuestProgram>;
let vmd: ReturnType<typeof startFakeVmd>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vm-"));
  program = startGuestProgram(directory);
  vmd = startFakeVmd({ directory, guestSocket: program.socket });
});

afterEach(async () => {
  vmd.close();
  await program.stop();
  rmSync(directory, { recursive: true });
});

const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const start = (image = IMAGE) => startVm({ socket: vmd.socket, image, vm: VM });

const until = (condition: () => boolean) =>
  Effect.gen(function* () {
    while (!condition()) yield* Effect.sleep("5 millis");
  }).pipe(Effect.timeout("4 seconds"));

test("runs a command in the VM and stops the VM with the scope", async () => {
  await run(
    Effect.gen(function* () {
      const { guest, restarted } = yield* start();
      const result = yield* guest.runCommand({
        command: "echo hello",
        directory,
        timeoutSeconds: 5,
      });

      expect(restarted).toBe(false);
      expect(result.output).toBe("hello\n");
      expect(vmd.running.has(VM)).toBe(true);
    }),
  );

  await run(until(() => vmd.running.size === 0));
  expect(vmd.connections.size).toBe(0);
});

test("a second start uses the disks of the first one", async () => {
  await run(start());

  const { restarted } = await run(start());

  expect(restarted).toBe(true);
});

test("the notice of a restart is given once", async () => {
  await run(start());
  const vm = await run(start());

  expect(await run(vm.takeRestartNotice)).toBe(true);
  expect(await run(vm.takeRestartNotice)).toBe(false);
});

test("an interrupted start closes the connection", async () => {
  vmd.nextAnswers.push("silence");

  await run(
    Effect.gen(function* () {
      const starting = yield* start().pipe(Effect.scoped, Effect.forkChild);
      yield* until(() => vmd.requests.length === 1);
      expect(vmd.connections.size).toBe(1);

      yield* Fiber.interrupt(starting);
      yield* until(() => vmd.connections.size === 0);
    }),
  );
});

test("waits for the old VM to stop", async () => {
  vmd.nextAnswers.push(IN_USE, IN_USE);

  await run(start());

  expect(vmd.requests).toHaveLength(3);
});

/** Returns the error of the start and the seconds that passed on the test clock. */
const failedStart = Effect.gen(function* () {
  const starting = yield* start().pipe(Effect.flip, Effect.forkChild);
  let seconds = 0;

  // The answers come from a real socket, so the clock moves in small steps.
  while (starting.pollUnsafe() === undefined) {
    yield* TestClock.adjust("1 second");
    yield* TestClock.withLive(Effect.sleep("5 millis"));
    seconds += 1;
  }

  return { error: yield* Fiber.join(starting), seconds };
});

test("gives up after 30 seconds on a VM that does not stop", async () => {
  vmd.nextAnswers.push(...Array.from({ length: 1000 }, () => IN_USE));

  const { error, seconds } = await run(
    failedStart.pipe(Effect.provide(TestClock.layer())),
  );

  expect(error._tag).toBe("VmInUse");
  expect(seconds).toBeWithin(30, 36);
});

test("stops a VM whose program does not answer for 60 seconds", async () => {
  await program.stop();

  await run(
    Effect.gen(function* () {
      const { error, seconds } = yield* failedStart;

      expect(error).toMatchObject({
        _tag: "GuestNotReady",
        reason: "No answer after 60 seconds",
      });
      expect(seconds).toBeWithin(60, 66);

      // The scope of the caller is still open.
      yield* TestClock.withLive(until(() => vmd.running.size === 0));
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test("a start with a time limit closes its connection at once", async () => {
  vmd.nextAnswers.push("silence");

  await run(
    Effect.gen(function* () {
      yield* start().pipe(Effect.timeoutOption("100 millis"));
      yield* until(() => vmd.connections.size === 0);
    }),
  );
});

test.each([
  [refusal("unknown_image"), { _tag: "ImageNotImported", image: IMAGE }],
  [
    refusal("image_mismatch", { image: OTHER_IMAGE }),
    { _tag: "ImageMismatch", vm: VM, imageOfDisks: OTHER_IMAGE },
  ],
  [refusal("image_too_large"), { _tag: "ImageTooLarge", image: IMAGE }],
  [refusal("vm_limit_reached"), { _tag: "VmLimitReached" }],
  [
    refusal("start_failed", { reason: "r", console: "c" }),
    { _tag: "VmStartFailed", reason: "r", console: "c" },
  ],
  [
    refusal("internal", { reason: "r" }),
    { _tag: "VmServiceFailed", reason: "r" },
  ],
])("reports the refusal %j", async (answer, expected) => {
  vmd.nextAnswers.push(answer);

  expect(await run(Effect.flip(start()))).toMatchObject(expected);
});

test("a mistake in a request is a defect", async () => {
  vmd.nextAnswers.push(refusal("invalid_request", { reason: "r" }));

  const exit = await run(Effect.exit(start()));

  expect(String(exit)).toContain("Die");
});

test("reports a service that does not run", async () => {
  vmd.close();

  expect((await run(Effect.flip(start())))._tag).toBe("VmServiceUnavailable");
});

test("reports a service that stops during a start", async () => {
  vmd.nextAnswers.push("silence");

  const error = await run(
    Effect.gen(function* () {
      const starting = yield* start().pipe(Effect.flip, Effect.forkChild);
      yield* until(() => vmd.requests.length === 1);
      vmd.close();

      return yield* Fiber.join(starting);
    }),
  );

  expect(error._tag).toBe("VmServiceUnavailable");
});

test("reports a VM that stops before its program answers", async () => {
  await program.stop();

  const error = await run(
    Effect.gen(function* () {
      const starting = yield* start().pipe(Effect.flip, Effect.forkChild);
      yield* until(() => vmd.running.has(VM));
      yield* Effect.sleep("50 millis");
      vmd.running.get(VM)?.();

      return yield* Fiber.join(starting);
    }).pipe(Effect.timeout("4 seconds")),
  );

  expect(error).toMatchObject({
    _tag: "GuestNotReady",
    reason: "The VM stopped",
  });
});

test("deletes the disks of a stopped VM", async () => {
  await run(start());
  vmd.nextAnswers.push(IN_USE);

  await run(deleteVm({ socket: vmd.socket, vm: VM }));

  expect(vmd.imageOfDisks.size).toBe(0);
});
