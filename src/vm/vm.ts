/** Starts a VM and connects to the program in it. */
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { connectGuest } from "./guest-client.ts";
import { type ImageId, requestStart, type VmId } from "./vmd.ts";

const GUEST_TIME_LIMIT = "60 seconds";

export class GuestNotReady extends Schema.TaggedError<
  GuestNotReady,
  { readonly brand: unique symbol }
>()("GuestNotReady", { vm: Schema.String, reason: Schema.String }) {}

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
  const socketRemoved = fs.exists(vsock).pipe(
    Effect.repeat({
      until: (exists) => !exists,
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.orDie,
  );

  const guest = yield* connectGuest(vsock).pipe(
    Effect.raceFirst(
      socketRemoved.pipe(Effect.andThen(notReady("The VM stopped"))),
    ),
    Effect.timeoutOrElse({
      duration: GUEST_TIME_LIMIT,
      orElse: () => notReady(`No answer after ${GUEST_TIME_LIMIT}`),
    }),
  );

  return { guest, restarted };
});
