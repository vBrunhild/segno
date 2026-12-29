/** Asks a service that speaks the protocol of `segno-vmd` the same questions, real or fake. */
import { Schema } from "effect";
import { existsSync } from "node:fs";
import { connect } from "node:net";

const Answer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      ok: Schema.Literal(true),
      image: Schema.optionalKey(Schema.String),
      vsock: Schema.optionalKey(Schema.String),
      restarted: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({
      ok: Schema.Literal(false),
      error: Schema.Struct({
        type: Schema.String,
        image: Schema.optionalKey(Schema.String),
      }),
    }),
  ]),
);
const decodeAnswer = Schema.decodeUnknownSync(Answer);

const openConnection = (socket: string) => {
  const connection = connect(socket);
  connection.setEncoding("utf8");

  const ask = (request: Schema.Json) =>
    new Promise<typeof Answer.Type>((resolve, reject) => {
      let text = "";
      const onData = (data: string) => {
        text += data;
        if (!text.endsWith("\n")) return;

        connection.off("data", onData);
        resolve(decodeAnswer(text));
      };

      connection.once("error", reject);
      connection.once("close", () =>
        reject(new Error("The service closed the connection")),
      );
      connection.on("data", onData);
      connection.write(`${JSON.stringify(request)}\n`);
    });

  return { ask, close: () => connection.destroy() };
};

/** Throws if an answer is wrong. The service must have both images, and the name must belong to the first. */
export async function checkVmdContract(options: {
  readonly socket: string;
  readonly name: string;
  readonly image: string;
  readonly otherImage: string;
}) {
  const { image, otherImage } = options;
  const vm = "contract";
  const start = { request: "start", image, vm };
  const remove = { request: "delete", vm };

  const expectAnswer = (
    question: string,
    answer: typeof Answer.Type,
    expected: Schema.Json,
  ) => {
    if (!Bun.deepEquals(answer, expected))
      throw new Error(
        `${question}: ${JSON.stringify(answer)} instead of ${JSON.stringify(expected)}`,
      );
  };

  const expectStarted = (
    question: string,
    answer: typeof Answer.Type,
    restarted: boolean,
  ) => {
    const vsock = answer.ok ? answer.vsock : undefined;
    if (vsock === undefined || !existsSync(vsock))
      throw new Error(`${question}: no vsock in ${JSON.stringify(answer)}`);

    expectAnswer(question, answer, { ok: true, vsock, restarted });
  };

  const inUse = { ok: false, error: { type: "vm_already_running" } };

  /** A VM needs a moment to stop after its connection closed. */
  const askWhenStopped = async (
    connection: ReturnType<typeof openConnection>,
    request: Schema.Json,
  ) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const answer = await connection.ask(request);
      if (!Bun.deepEquals(answer, inUse)) return answer;

      await Bun.sleep(100);
    }
    throw new Error("The VM did not stop");
  };

  const owner = openConnection(options.socket);
  const other = openConnection(options.socket);

  try {
    expectAnswer(
      "name of an image",
      await owner.ask({ request: "resolve", name: options.name }),
      { ok: true, image },
    );
    expectAnswer(
      "name without an image",
      await owner.ask({ request: "resolve", name: "no-image" }),
      { ok: false, error: { type: "unknown_image" } },
    );

    expectStarted("first start", await owner.ask(start), false);
    expectAnswer("start of a running VM", await other.ask(start), inUse);
    expectAnswer("delete of a running VM", await other.ask(remove), inUse);

    owner.close();
    expectAnswer(
      "start with another image",
      await askWhenStopped(other, { ...start, image: otherImage }),
      { ok: false, error: { type: "image_mismatch", image } },
    );
    expectStarted("restart", await other.ask(start), true);

    other.close();
    const last = openConnection(options.socket);
    try {
      expectAnswer("delete", await askWhenStopped(last, remove), { ok: true });
      expectAnswer("second delete", await last.ask(remove), { ok: true });
      expectStarted("start after the delete", await last.ask(start), false);
    } finally {
      last.close();
    }
  } finally {
    owner.close();
    other.close();
  }
}
