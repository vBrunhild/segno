/** The program that runs in each VM and does what the worker asks. */
import { BunRuntime, BunServices, BunSocketServer } from "@effect/platform-bun";
import { Config, Effect, Fiber, FileSystem, Layer, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { Guest, GuestFileError } from "./guest.ts";

const MAX_OUTPUT_BYTES = 256 * 1024;

/** Keeps only the end of the output, because errors are usually there. */
const makeTail = () => {
  let bytes = Buffer.alloc(0);
  let omittedBytes = 0;

  return {
    add: (chunk: Uint8Array) => {
      const all = Buffer.concat([bytes, chunk]);
      const excess = Math.max(0, all.length - MAX_OUTPUT_BYTES);

      bytes = all.subarray(excess);
      omittedBytes += excess;
    },
    result: () => ({ output: bytes.toString("utf8"), omittedBytes }),
  };
};

const GuestLive = Guest.toLayer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const runCommand = Effect.fn("Guest.runCommand")(function* (options: {
      readonly command: string;
      readonly directory: string;
      readonly timeoutSeconds: number;
    }) {
      const tail = makeTail();

      const exitCode = yield* Effect.gen(function* () {
        const process = yield* ChildProcess.make(
          "bash",
          ["-c", options.command],
          {
            cwd: options.directory,
            extendEnv: true,
            stdin: "ignore",
            detached: true,
            killSignal: "SIGKILL",
          },
        );
        const reading = yield* process.all.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => tail.add(chunk))),
          Effect.forkScoped,
        );

        const code = yield* process.exitCode;

        // A program that the command left in the background can keep the output open.
        yield* Fiber.join(reading).pipe(Effect.timeoutOption("200 millis"));

        return Number(code);
      }).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: options.timeoutSeconds * 1000,
          orElse: () => Effect.succeed(null),
        }),
        Effect.orDie,
      );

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
