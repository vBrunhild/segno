/** The VMs of one run. */
import { Context, Effect, FileSystem, Layer, Schema, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import type { RunId } from "../api.ts";
import { ProcessWorker, retryOrStop } from "../process-worker-service.ts";
import type { VmSettings } from "./settings.ts";
import { startVm } from "./vm.ts";
import { ImageId, VmId } from "./vmd.ts";

export class ImageNotConfigured extends Schema.TaggedError<
  ImageNotConfigured,
  { readonly brand: unique symbol }
>()("ImageNotConfigured", { image: Schema.String }) {}

export const vmIdOf = (runId: RunId, name: string) =>
  VmId.make(`${runId}-${name}`);

type Started = ReturnType<typeof startVm>;

const decodeImage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ image: ImageId })),
);

export class RunVms extends Context.Service<
  RunVms,
  {
    /**
     * The VM stops with the scope, but its disks stay for the next start with the same name.
     * If the VM stops earlier, the worker stops too.
     * The name has at most 27 letters, digits and hyphens.
     */
    start(options: {
      readonly name: string;
      readonly image: string;
    }): Effect.Effect<
      Effect.Success<Started>,
      Effect.Error<Started> | ImageNotConfigured,
      Scope.Scope
    >;
  }
>()("segno/vm/RunVms") {
  static readonly layer = (runId: RunId, { socket, images }: VmSettings) =>
    Layer.effect(
      RunVms,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const worker = yield* ProcessWorker;

        /** The first start fixes the image, because the disks fit only that image. */
        const imageOfVm = Effect.fn("RunVms.imageOfVm")(function* (
          name: string,
          imageName: string,
        ) {
          const configured = Object.hasOwn(images, imageName)
            ? images[imageName]
            : undefined;

          if (configured !== undefined)
            yield* sql`
              INSERT INTO virtual_machines (run_id, name, image)
              VALUES (${runId}, ${name}, ${configured})
              ON CONFLICT DO NOTHING
            `.pipe(retryOrStop, Effect.provideService(ProcessWorker, worker));

          const [row] = yield* sql`
            SELECT image FROM virtual_machines
            WHERE run_id = ${runId} AND name = ${name}
          `.pipe(
            retryOrStop,
            Effect.provideService(ProcessWorker, worker),
            Effect.flatMap((rows) => decodeImage(rows)),
            Effect.orDie,
          );
          if (row === undefined)
            return yield* new ImageNotConfigured({ image: imageName });

          return row.image;
        });

        return RunVms.of({
          start: Effect.fn("RunVms.start")(function* (options) {
            const vm = vmIdOf(runId, options.name);
            const image = yield* imageOfVm(options.name, options.image);

            const started = yield* startVm({ socket, image, vm }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
            );

            // After the start, so that the scope ends this wait before it stops the VM.
            yield* started.stopped.pipe(
              Effect.andThen(Effect.logError("A VM stopped", { vm })),
              Effect.andThen(worker.stop),
              Effect.forkScoped,
            );

            return started;
          }),
        });
      }),
    );
}
