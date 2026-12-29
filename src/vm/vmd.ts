/** Talks to `segno-vmd`, the root service that starts the VMs. Its README describes the protocol. */
import { Effect, Schedule, Schema } from "effect";
import { createConnection, type Socket } from "node:net";

const RETRY_LIMIT = "30 seconds";

export const VmId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
).pipe(Schema.brand("VmId"));
export type VmId = typeof VmId.Type;

export const ImageId = Schema.String.check(
  Schema.isPattern(/^sha256:[0-9a-f]{64}$/),
).pipe(Schema.brand("ImageId"));
export type ImageId = typeof ImageId.Type;

export const ImageName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
).pipe(Schema.brand("ImageName"));
export type ImageName = typeof ImageName.Type;

/** The service does not run, or it closed the connection. */
export class VmServiceUnavailable extends Schema.TaggedError<
  VmServiceUnavailable,
  { readonly brand: unique symbol }
>()("VmServiceUnavailable", { reason: Schema.String }) {}

export class VmServiceFailed extends Schema.TaggedError<
  VmServiceFailed,
  { readonly brand: unique symbol }
>()("VmServiceFailed", { reason: Schema.String }) {}

export class ImageNotImported extends Schema.TaggedError<
  ImageNotImported,
  { readonly brand: unique symbol }
>()("ImageNotImported", { image: ImageId }) {}

/** No imported image has this name. */
export class UnknownImageName extends Schema.TaggedError<
  UnknownImageName,
  { readonly brand: unique symbol }
>()("UnknownImageName", { imageName: Schema.String }) {}

/** The disks of the VM belong to another image. */
export class ImageMismatch extends Schema.TaggedError<
  ImageMismatch,
  { readonly brand: unique symbol }
>()("ImageMismatch", { vm: VmId, imageOfDisks: ImageId }) {}

export class ImageTooLarge extends Schema.TaggedError<
  ImageTooLarge,
  { readonly brand: unique symbol }
>()("ImageTooLarge", { image: ImageId }) {}

export class VmInUse extends Schema.TaggedError<
  VmInUse,
  { readonly brand: unique symbol }
>()("VmInUse", { vm: VmId }) {}

export class VmLimitReached extends Schema.TaggedError<
  VmLimitReached,
  { readonly brand: unique symbol }
>()("VmLimitReached", {}) {}

export class VmStartFailed extends Schema.TaggedError<
  VmStartFailed,
  { readonly brand: unique symbol }
>()("VmStartFailed", { reason: Schema.String, console: Schema.String }) {}

const ResolveRefusal = Schema.Union([
  Schema.Struct({ type: Schema.Literal("unknown_image") }),
  Schema.Struct({ type: Schema.Literal("internal"), reason: Schema.String }),
]);

const StartRefusal = Schema.Union([
  Schema.Struct({ type: Schema.Literal("unknown_image") }),
  Schema.Struct({ type: Schema.Literal("image_mismatch"), image: ImageId }),
  Schema.Struct({ type: Schema.Literal("image_too_large") }),
  Schema.Struct({ type: Schema.Literal("vm_already_running") }),
  Schema.Struct({ type: Schema.Literal("vm_limit_reached") }),
  Schema.Struct({
    type: Schema.Literal("start_failed"),
    reason: Schema.String,
    console: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("internal"), reason: Schema.String }),
]);

const DeleteRefusal = Schema.Union([
  Schema.Struct({ type: Schema.Literal("vm_already_running") }),
  Schema.Struct({ type: Schema.Literal("internal"), reason: Schema.String }),
]);

const decodeResolveAnswer = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok: Schema.Literal(true), image: ImageId }),
      Schema.Struct({ ok: Schema.Literal(false), error: ResolveRefusal }),
    ]),
  ),
);

const decodeStartAnswer = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        ok: Schema.Literal(true),
        vsock: Schema.String,
        restarted: Schema.Boolean,
      }),
      Schema.Struct({ ok: Schema.Literal(false), error: StartRefusal }),
    ]),
  ),
);

const decodeDeleteAnswer = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok: Schema.Literal(true) }),
      Schema.Struct({ ok: Schema.Literal(false), error: DeleteRefusal }),
    ]),
  ),
);

const openConnection = (path: string) =>
  Effect.acquireRelease(
    Effect.callback<Socket, VmServiceUnavailable>((resume) => {
      const connection = createConnection({ path });
      connection.setEncoding("utf8");
      connection.once("connect", () => resume(Effect.succeed(connection)));

      // Stays for the life of the connection, because Node throws an error that has no listener.
      connection.on("error", (error) =>
        resume(
          Effect.fail(new VmServiceUnavailable({ reason: error.message })),
        ),
      );

      return Effect.sync(() => connection.destroy());
    }),
    (connection) => Effect.sync(() => connection.destroy()),
    { interruptible: true },
  );

const sendRequest = (connection: Socket, request: Schema.Json) =>
  Effect.callback<string, VmServiceUnavailable>((resume) => {
    const closed = Effect.fail(
      new VmServiceUnavailable({ reason: "The service closed the connection" }),
    );
    if (connection.destroyed) return resume(closed);

    let answer = "";
    const onData = (text: string) => {
      answer += text;
      if (answer.endsWith("\n")) finish(Effect.succeed(answer));
    };
    const onClose = () => finish(closed);
    const stopListening = () => {
      connection.off("data", onData);
      connection.off("close", onClose);
    };
    const finish = (result: Effect.Effect<string, VmServiceUnavailable>) => {
      stopListening();
      resume(result);
    };

    connection.on("data", onData);
    connection.on("close", onClose);
    connection.write(`${JSON.stringify(request)}\n`);

    return Effect.sync(stopListening);
  });

/** After a crash of a worker, its VM needs a moment to stop. */
const retryWhileInUse = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.retry({
      while: (error) => error._tag === "VmInUse",
      schedule: Schedule.spaced("100 millis").pipe(
        Schedule.upTo({ duration: RETRY_LIMIT }),
      ),
    }),
  );

/** The name can move to another image at any time. */
export const resolveImage = Effect.fn("resolveImage")(function* (options: {
  readonly socket: string;
  readonly name: ImageName;
}) {
  const { name } = options;
  const connection = yield* openConnection(options.socket);

  const line = yield* sendRequest(connection, { request: "resolve", name });
  const answer = yield* decodeResolveAnswer(line).pipe(Effect.orDie);
  if (answer.ok) return answer.image;

  const { error } = answer;
  switch (error.type) {
    case "unknown_image":
      return yield* new UnknownImageName({ imageName: name });
    case "internal":
      return yield* new VmServiceFailed({ reason: error.reason });
  }
}, Effect.scoped);

/** The VM runs until the scope closes. The program in the VM may not listen yet. */
export const requestStart = Effect.fn("requestStart")(function* (options: {
  readonly socket: string;
  readonly image: ImageId;
  readonly vm: VmId;
}) {
  const { image, vm } = options;
  const connection = yield* openConnection(options.socket);

  const start = Effect.gen(function* () {
    const line = yield* sendRequest(connection, {
      request: "start",
      image,
      vm,
    });
    const answer = yield* decodeStartAnswer(line).pipe(Effect.orDie);
    if (answer.ok) return answer;

    const { error } = answer;
    switch (error.type) {
      case "unknown_image":
        return yield* new ImageNotImported({ image });
      case "image_mismatch":
        return yield* new ImageMismatch({ vm, imageOfDisks: error.image });
      case "image_too_large":
        return yield* new ImageTooLarge({ image });
      case "vm_already_running":
        return yield* new VmInUse({ vm });
      case "vm_limit_reached":
        return yield* new VmLimitReached();
      case "start_failed":
        return yield* new VmStartFailed({
          reason: error.reason,
          console: error.console,
        });
      case "internal":
        return yield* new VmServiceFailed({ reason: error.reason });
    }
  });

  return yield* start.pipe(retryWhileInUse);
});

/** Deletes the write disks of a stopped VM. Succeeds if there are none. */
export const deleteVm = Effect.fn("deleteVm")(function* (options: {
  readonly socket: string;
  readonly vm: VmId;
}) {
  const { vm } = options;
  const connection = yield* openConnection(options.socket);

  const remove = Effect.gen(function* () {
    const line = yield* sendRequest(connection, { request: "delete", vm });
    const answer = yield* decodeDeleteAnswer(line).pipe(Effect.orDie);
    if (answer.ok) return;

    const { error } = answer;
    switch (error.type) {
      case "vm_already_running":
        return yield* new VmInUse({ vm });
      case "internal":
        return yield* new VmServiceFailed({ reason: error.reason });
    }
  });

  yield* remove.pipe(retryWhileInUse);
}, Effect.scoped);
