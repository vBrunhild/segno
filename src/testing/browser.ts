import { Effect } from "effect";

/** Opens the page in an own Chromium, never in the browser of the user. */
export const openPage = Effect.fn("openPage")(function* (url: string) {
  const view = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Bun.WebView({
          backend: { type: "chrome", url: false },
          width: 1200,
          height: 900,
        }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );
  yield* Effect.promise(() => view.navigate(url));

  return view;
});

/** The script is a JavaScript expression. */
export const evaluate = <A>(view: Bun.WebView, script: string) =>
  Effect.promise(() => view.evaluate<A>(script));

export const waitForText = Effect.fn("waitForText")(function* (
  view: Bun.WebView,
  text: string,
) {
  const deadline = Date.now() + 10_000;

  while (true) {
    const visible = yield* evaluate<string>(view, "document.body.innerText");
    if (visible.includes(text)) return;
    if (Date.now() > deadline)
      return yield* Effect.die(
        new Error(`The page does not show "${text}", but: ${visible}`),
      );

    yield* Effect.sleep("50 millis");
  }
});

export const setOffline = (view: Bun.WebView, offline: boolean) =>
  Effect.promise(async () => {
    await view.cdp("Network.enable");
    await view.cdp("Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  });
