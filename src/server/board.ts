/** Serves the page of `src/board`. The files contain no data, so they need no token. */
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
// TypeScript ignores the attribute and sees the type of the module.
import * as css from "../board/board.css" with { type: "text" };
import * as actions from "../board/actions.ts" with { type: "text" };
import * as conversations from "../board/conversations.ts" with { type: "text" };
import * as dom from "../board/dom.ts" with { type: "text" };
import * as format from "../board/format.ts" with { type: "text" };
import * as html from "../board/index.html" with { type: "text" };
import * as main from "../board/main.ts" with { type: "text" };
import * as requests from "../board/requests.ts" with { type: "text" };
import * as runList from "../board/run-list.ts" with { type: "text" };
import * as runPage from "../board/run-page.ts" with { type: "text" };
import * as timeline from "../board/timeline.ts" with { type: "text" };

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
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};

/** Uses only text that is part of the program, because the server can run as one bundled file. */
const bundle = Effect.promise(async () => {
  const { outputs } = await Bun.build({
    entrypoints: ["/board/main.ts"],
    files: {
      "/board/main.ts": textOf(main),
      "/board/actions.ts": textOf(actions),
      "/board/conversations.ts": textOf(conversations),
      "/board/dom.ts": textOf(dom),
      "/board/format.ts": textOf(format),
      "/board/requests.ts": textOf(requests),
      "/board/run-list.ts": textOf(runList),
      "/board/run-page.ts": textOf(runPage),
      "/board/timeline.ts": textOf(timeline),
    },
    target: "browser",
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
