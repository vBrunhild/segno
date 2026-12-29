/** Starts a VM and connects to the program in it. */
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Schedule,
  Schema,
  Scope,
} from "effect";
import type { RpcClientError } from "effect/rpc";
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

type StartedVm = Effect.Success<ReturnType<typeof startVm>>;

/** Runs `onLost` instead of a request that got no answer, because the program in the VM stopped. */
export const handleLostGuest = (
  vm: StartedVm,
  onLost: Effect.Effect<never>,
) => {
  const answerOrLost = <A, E>(
    request: Effect.Effect<A, E | RpcClientError.RpcClientError>,
  ) =>
    request.pipe(
      Effect.catchTag("RpcClientError", (error) =>
        Effect.logError("The connection to a VM broke", error).pipe(
          Effect.andThen(onLost),
        ),
      ),
      // The program interrupts its requests when it stops. An interrupt of the caller does not come here.
      Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
        Effect.logError("The program in a VM stopped").pipe(
          Effect.andThen(onLost),
        ),
      ),
    );

  const { guest } = vm;

  return {
    ...vm,
    guest: {
      runCommand: (request: Parameters<typeof guest.runCommand>[0]) =>
        answerOrLost(guest.runCommand(request)),
      readFile: (request: Parameters<typeof guest.readFile>[0]) =>
        answerOrLost(guest.readFile(request)),
      writeFile: (request: Parameters<typeof guest.writeFile>[0]) =>
        answerOrLost(guest.writeFile(request)),
      sync: () => answerOrLost(guest.sync()),
    },
  };
};

export type Vm = ReturnType<typeof handleLostGuest>;
