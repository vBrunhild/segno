/** Speaks the protocol of `segno-vmd` without VMs. Each "VM" is a proxy to one guest program. */
import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { GUEST_PORT } from "../vm/guest.ts";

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
}) {
  const socket = join(options.directory, "vmd.sock");
  mkdirSync(join(options.directory, "vsock"));

  const requests: Array<Answer> = [];
  const nextAnswers: Array<Answer | "silence"> = [];
  const imageOfDisks = new Map<string, unknown>();
  const running = new Map<string, () => void>();
  const connections = new Set<Socket>();
  let vsockCount = 0;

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

  const start = (vm: string, image: unknown): Promise<Answer> => {
    const restarted = imageOfDisks.has(vm);
    imageOfDisks.set(vm, image);

    vsockCount += 1;
    const vsock = join(options.directory, "vsock", `${vsockCount}.sock`);
    const clients = new Set<Socket>();
    const server: Server = createServer((client) => {
      clients.add(client);
      connectToGuest(client);
    });

    running.set(vm, () => {
      running.delete(vm);
      server.close();
      for (const client of clients) client.destroy();
      rmSync(vsock, { force: true });
    });

    return new Promise((resolve) =>
      server.listen(vsock, () => resolve({ ok: true, vsock, restarted })),
    );
  };

  const answer = async (
    request: Answer,
    setVm: (vm: string) => void,
  ): Promise<Answer> => {
    const vm = String(request["vm"]);
    if (running.has(vm)) return refusal("vm_already_running");

    if (request["request"] === "delete") {
      imageOfDisks.delete(vm);
      return { ok: true };
    }

    const image = imageOfDisks.get(vm);
    if (image !== undefined && image !== request["image"])
      return refusal("image_mismatch", { image });

    setVm(vm);
    return start(vm, request["image"]);
  };

  const server = createServer((connection) => {
    let ownVm: string | undefined;
    let text = "";
    connections.add(connection);

    connection.on("error", () => connection.destroy());
    connection.on("close", () => {
      connections.delete(connection);
      if (ownVm !== undefined) running.get(ownVm)?.();
    });
    connection.on("data", async (data) => {
      text += data.toString();
      if (!text.endsWith("\n")) return;

      const request = JSON.parse(text);
      text = "";
      requests.push(request);

      const next = nextAnswers.shift();
      if (next === "silence") return;

      const response =
        next ?? (await answer(request, (started) => (ownVm = started)));
      connection.write(`${JSON.stringify(response)}\n`);
    });
  });
  server.listen(socket);

  return {
    socket,
    requests,
    nextAnswers,
    connections,
    running,
    imageOfDisks,
    close: () => {
      for (const connection of connections) connection.destroy();
      server.close();
    },
  };
}
