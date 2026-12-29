/** A local server in the place of a model provider. */
import type { Schema } from "effect";

export const eventStream = (events: ReadonlyArray<Schema.Json>) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

/** In the last event of Radius. */
export const usage = {
  input: 10,
  output: 5,
  cacheRead: 3,
  cacheWrite: 2,
  totalTokens: 20,
  cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

export function startFakeProvider() {
  const requests: Array<{ readonly headers: Headers; readonly body: any }> = [];
  const nextAnswers: Array<Response> = [];

  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      requests.push({
        headers: request.headers,
        body: request.method === "GET" ? undefined : await request.json(),
      });

      return (
        nextAnswers.shift() ??
        new Response("No answer is left", { status: 418 })
      );
    },
  });

  return {
    url: server.url.href,
    requests,
    nextAnswers,
    close: () => server.stop(true),
  };
}
