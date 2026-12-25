/** Connects a worker to the program in its VM. */
import { BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Schedule } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { createConnection, type Socket as NetSocket } from "node:net";
import { Guest, GUEST_PORT } from "./guest.ts";

/** Firecracker connects to a port of the VM after the line "CONNECT <port>" and answers "OK ...". */
const openVsock = (path: string) =>
  Effect.acquireRelease(
    Effect.callback<NetSocket, Socket.SocketError>((resume) => {
      const connection = createConnection({ path });
      let answer = "";

      const fail = (cause: unknown) => {
        connection.destroy();
        resume(
          Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
            }),
          ),
        );
      };
      const onClose = () => fail(new Error("The VM closed the connection"));

      // Reads single bytes, so that data after the answer stays in the connection.
      const onReadable = () => {
        for (;;) {
          const byte: Buffer | null = connection.read(1);
          if (byte === null) return;

          answer += byte.toString("latin1");
          if (answer.endsWith("\n")) break;
        }

        connection.off("readable", onReadable);
        connection.off("close", onClose);
        if (!answer.startsWith("OK ")) return fail(new Error(answer.trim()));

        resume(Effect.succeed(connection));
      };

      connection.on("error", fail);
      connection.on("close", onClose);
      connection.on("readable", onReadable);
      connection.write(`CONNECT ${GUEST_PORT}\n`);

      return Effect.sync(() => connection.destroy());
    }),
    (connection) => Effect.sync(() => connection.destroy()),
    // A VM that hangs never answers, so a time limit must be able to stop the wait.
    { interruptible: true },
  );

/** A VM under load can be silent for longer than the 5 seconds of Effect. */
const SILENCE_LIMIT = "30 seconds";

const reconnectPolicy = Schedule.spaced("100 millis");

/**
 * Waits until the program in the VM answers, without a time limit.
 * Later requests fail if the connection breaks.
 */
export const connectGuest = Effect.fn("connectGuest")(function* (
  socketPath: string,
) {
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket({
      retryTransientErrors: true,
      retryPolicy: reconnectPolicy,
      pingTimeout: SILENCE_LIMIT,
    }).pipe(
      Layer.provide(
        Layer.effect(
          Socket.Socket,
          BunSocket.fromDuplex(openVsock(socketPath)),
        ),
      ),
      Layer.provide(RpcSerialization.layerNdjson),
    ),
  );

  const guest = yield* RpcClient.make(Guest).pipe(Effect.provide(protocol));

  // A VM that starts can accept the connection before the program listens, and then close it.
  yield* guest.sync().pipe(Effect.retry(reconnectPolicy));

  return guest;
});
