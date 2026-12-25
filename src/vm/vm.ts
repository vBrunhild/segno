/** Starts a VM and connects to the program in it. */
import { Effect, Exit, FileSystem, Schedule, Schema, Scope } from "effect";
import { connectGuest } from "./guest-client.ts";
import { type ImageId, requestStart, type VmId } from "./vmd.ts";

const GUEST_TIME_LIMIT = "60 seconds";

export class GuestNotReady extends Schema.TaggedError<
  GuestNotReady,
  { readonly brand: unique symbol }
>()("GuestNotReady", { vm: Schema.String, reason: Schema.String }) {}

/** Closes what the effect opened: at once if it fails, else with the scope of the caller. */
const closeOnFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);

    return yield* effect.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });

/** The VM stops with the scope. Changes that the guest did not `sync` before can be lost. */
export const startVm = Effect.fn("startVm")(function* (options: {
  readonly socket: string;
  readonly image: ImageId;
  readonly vm: VmId;
}) {
  const fs = yield* FileSystem.FileSystem;
  const notReady = (reason: string) =>
    Effect.fail(new GuestNotReady({ vm: options.vm, reason }));

  const { vsock, restarted } = yield* requestStart(options);

  // The service does not report a VM that stops by itself, but it removes the socket.
  const stopped = fs.exists(vsock).pipe(
    // During the removal, the directory of the socket can already belong to root.
    Effect.orElseSucceed(() => false),
    Effect.repeat({
      until: (exists) => !exists,
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.asVoid,
  );

  const guest = yield* connectGuest(vsock).pipe(
    Effect.raceFirst(stopped.pipe(Effect.andThen(notReady("The VM stopped")))),
    Effect.timeoutOrElse({
      duration: GUEST_TIME_LIMIT,
      orElse: () => notReady(`No answer after ${GUEST_TIME_LIMIT}`),
    }),
  );

  let isNoticeDue = restarted;
  /** True once after a restart, so that one command result can report it. */
  const takeRestartNotice = Effect.sync(() => {
    const isDue = isNoticeDue;
    isNoticeDue = false;

    return isDue;
  });

  return { guest, restarted, stopped, takeRestartNotice };
}, closeOnFailure);

export type Vm = Effect.Success<ReturnType<typeof startVm>>;
