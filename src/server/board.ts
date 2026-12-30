/** Serves the page of `src/board`. The files contain no data, so they need no token. */
import { transformAsync } from "@solidjs/compiler";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { join } from "node:path";
// TypeScript ignores the attribute and sees the type of the module.
import * as css from "../board/board.css" with { type: "text" };
import * as html from "../board/index.html" with { type: "text" };

const textOf = (module: unknown) => (module as { default: string }).default;

const HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types solid",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};

const solid: Bun.BunPlugin = {
  name: "solid",
  setup: (build) => {
    build.onLoad({ filter: /\.tsx$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const { code } = await transformAsync(source, { filename: path });

      return { contents: code, loader: "ts" };
    });
  },
};

const bundle = Effect.promise(async () => {
  const { outputs } = await Bun.build({
    entrypoints: [join(import.meta.dir, "../board/main.tsx")],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [solid],
  });

  return outputs[0]!.text();
});

const file = (path: `/${string}`, text: string, contentType: string) =>
  HttpRouter.add(
    "GET",
    path,
    HttpServerResponse.text(text, { contentType, headers: HEADERS }),
  );

export const boardLayer = Layer.unwrap(
  Effect.map(bundle, (script) =>
    Layer.mergeAll(
      file("/", textOf(html), "text/html; charset=utf-8"),
      file("/board.js", script, "text/javascript; charset=utf-8"),
      file("/board.css", textOf(css), "text/css; charset=utf-8"),
    ),
  ),
);
