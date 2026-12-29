/** Speaks the protocol of `segno-vmd` without VMs. Each "VM" is a proxy to one guest program. */
import { Schema } from "effect";
import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { GUEST_PORT } from "../vm/guest.ts";
import { ImageId, ImageName, VmId } from "../vm/vmd.ts";

const Request = Schema.Union([
  Schema.Struct({ request: Schema.Literal("resolve"), name: ImageName }),
  Schema.Struct({
    request: Schema.Literal("start"),
    image: ImageId,
    vm: VmId,
  }),
  Schema.Struct({ request: Schema.Literal("delete"), vm: VmId }),
]);
type Request = typeof Request.Type;

/** The real service also refuses a field that it does not know. */
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Request), {
  onExcessProperty: "error",
});

type Answer = Readonly<Record<string, unknown>>;

export const refusal = (type: string, fields: Answer = {}): Answer => ({
  ok: false,
  error: { type, ...fields },
});

export function startFakeVmd(options: {
  /** Short, because the path of a Unix socket has at most 107 bytes. */
  readonly directory: string;

  /** The socket of a guest program. Without it, no guest answers. */
  readonly guestSocket?: string;

  readonly images?: Readonly<Record<string, ImageId>>;
}) {
  const socket = join(options.directory, "vmd.sock");
  mkdirSync(join(options.directory, "vsock"));

  const requests: Array<Request> = [];
  const nextAnswers: Array<Answer | "silence"> = [];
  const images = new Map(Object.entries(options.images ?? {}));
  const imageOfDisks = new Map<string, string>();
  const running = new Map<string, () => void>();
  const connections = new Set<Socket>();
  let refusesStarts = false;

  /** Does the same handshake as the vsock device of Firecracker. */
  const connectToGuest = (client: Socket) => {
    client.on("error", () => client.destroy());
    client.once("data", (data) => {
      if (
        options.guestSocket === undefined ||
        data.toString() !== `CONNECT ${GUEST_PORT}\n`
      )
        return client.destroy();

      const guest = connect(options.guestSocket);
      guest.on("error", () => client.destroy());
      guest.once("connect", () => {
        client.write("OK 5000\n");
        client.pipe(guest);
        guest.pipe(client);
      });
    });
  };

  /** Returns the function that stops this VM, and not a later one with the same ID. */
  const start = async (vm: string, image: string) => {
    const restarted = imageOfDisks.has(vm);
    imageOfDisks.set(vm, image);

    const vsock = join(options.directory, "vsock", `${vm}.sock`);
    const clients = new Set<Socket>();
    const server: Server = createServer((client) => {
      clients.add(client);
      connectToGuest(client);
    });

    const stop = () => {
      if (running.get(vm) !== stop) return;

      running.delete(vm);
      server.close();
      for (const client of clients) client.destroy();
      rmSync(vsock, { force: true });
    };
    running.set(vm, stop);

    await new Promise<void>((resolve) => server.listen(vsock, resolve));
    return { stop, answer: { ok: true, vsock, restarted } };
  };

  const server = createServer((connection) => {
    let stopOwnVm: (() => void) | undefined;
    let text = "";
    connections.add(connection);

    const answer = async (request: Request): Promise<Answer> => {
      if (request.request === "resolve") {
        const image = images.get(request.name);
        return image === undefined
          ? refusal("unknown_image")
          : { ok: true, image };
      }

      const { vm } = request;
      if (request.request === "start" && stopOwnVm !== undefined)
        return refusal("invalid_request", { reason: "a second start" });
      if (running.has(vm)) return refusal("vm_already_running");

      if (request.request === "delete") {
        imageOfDisks.delete(vm);
        return { ok: true };
      }

      if (refusesStarts) return refusal("vm_limit_reached");

      const image = imageOfDisks.get(vm);
      if (image !== undefined && image !== request.image)
        return refusal("image_mismatch", { image });

      const started = await start(vm, request.image);
      stopOwnVm = started.stop;
      if (connection.destroyed) stopOwnVm();
      return started.answer;
    };

    connection.on("error", () => connection.destroy());
    connection.on("close", () => {
      connections.delete(connection);
      stopOwnVm?.();
    });
    connection.on("data", async (data) => {
      text += data.toString();
      if (!text.endsWith("\n")) return;

      const request = decodeRequest(text);
      text = "";
      requests.push(request);

      const next = nextAnswers.shift();
      if (next === "silence") return;

      const response = next ?? (await answer(request));
      connection.write(`${JSON.stringify(response)}\n`);
    });
  });
  server.listen(socket);

  return {
    socket,
    requests,
    nextAnswers,
    images,
    connections,
    running,
    imageOfDisks,
    refuseStarts: () => {
      refusesStarts = true;
    },
    close: () => {
      for (const connection of connections) connection.destroy();
      server.close();
    },
  };
}
