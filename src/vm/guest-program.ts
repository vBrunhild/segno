/** The program that runs in each VM and does what the worker asks. */
import { BunRuntime, BunServices, BunSocketServer } from "@effect/platform-bun";
import { Config, Effect, Fiber, FileSystem, Layer, Path, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { constants } from "node:os";
import { Guest, GuestCommandError, GuestFileError } from "./guest.ts";
import { makeOutputTail } from "./output-tail.ts";

const MAX_OUTPUT_BYTES = 256 * 1024;

/** The same code as in a shell, such as 137 for SIGKILL. */
const exitCodeOf = (status: ChildProcessSpawner.ExitStatus) =>
  status._tag === "Exited"
    ? Number(status.code)
    : 128 + constants.signals[status.signal as keyof typeof constants.signals];

const GuestLive = Guest.toLayer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const programScope = yield* Effect.scope;

    const runCommand = Effect.fn("Guest.runCommand")(function* (options: {
      readonly command: string;
      readonly directory: string;
      readonly timeoutSeconds: number;
    }) {
      const tail = makeOutputTail(MAX_OUTPUT_BYTES);

      const status = yield* Effect.gen(function* () {
        const process = yield* ChildProcess.make(
          "bash",
          ["-c", options.command],
          {
            cwd: options.directory,
            extendEnv: true,
            stdin: "ignore",
            detached: true,
          },
        );
        // Otherwise the end of the command also kills the programs that it left in the background.
        yield* Effect.asVoid(process.unref);

        // Reads until the last of these programs ends, because a full pipe would block them.
        const reading = yield* process.all.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => tail.add(chunk))),
          Effect.forkIn(programScope),
        );

        const status = yield* process.exitStatus.pipe(
          Effect.onInterrupt(() =>
            Effect.ignore(process.kill({ killSignal: "SIGKILL" })),
          ),
          Effect.timeoutOrElse({
            duration: options.timeoutSeconds * 1000,
            orElse: () => Effect.succeed(null),
          }),
        );
        yield* Fiber.await(reading).pipe(Effect.timeoutOption("200 millis"));

        return status;
      }).pipe(
        Effect.scoped,
        Effect.mapError(
          (error) => new GuestCommandError({ reason: error.message }),
        ),
      );

      const exitCode = status === null ? null : exitCodeOf(status);
      return { exitCode, ...tail.result() };
    });

    return Guest.of({
      runCommand: (options) => runCommand(options),

      readFile: ({ path: file }) =>
        fs
          .readFile(file)
          .pipe(
            Effect.mapError(
              (error) =>
                new GuestFileError({ path: file, reason: error.message }),
            ),
          ),

      writeFile: ({ path: file, content }) =>
        fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
          Effect.andThen(fs.writeFile(file, content)),
          Effect.mapError(
            (error) =>
              new GuestFileError({ path: file, reason: error.message }),
          ),
        ),

      sync: () =>
        ChildProcess.make("sync", []).pipe(
          Effect.flatMap((process) => process.exitCode),
          Effect.flatMap((code) =>
            Number(code) === 0
              ? Effect.void
              : Effect.die(`sync ended with exit code ${code}`),
          ),
          Effect.scoped,
          Effect.orDie,
        ),
    });
  }),
);

const ServerLayer = Layer.unwrap(
  Config.String("SEGNO_GUEST_SOCKET").pipe(
    Effect.map((socket) =>
      RpcServer.layer(Guest).pipe(
        Layer.provide(GuestLive),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(BunSocketServer.layer({ path: socket })),
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(BunServices.layer),
      ),
    ),
  ),
);

BunRuntime.runMain(Layer.launch(ServerLayer));
