import { Console, Effect, Option } from "effect";
import { ChildProcess } from "effect/process";
import { connectToServer } from "./server.ts";

/** Returns whether the browser starts. */
const openInBrowser = Effect.fn("openInBrowser")(
  function* (link: string) {
    const opener = yield* ChildProcess.make("xdg-open", [link], {
      // The libraries for the keyring can stop a browser from starting.
      env: { LD_LIBRARY_PATH: undefined },
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    yield* Effect.asVoid(opener.unref);

    // Without a desktop, xdg-open runs until the owner closes the browser.
    const exitCode = yield* opener.exitCode.pipe(
      Effect.timeoutOption("3 seconds"),
    );

    return Option.getOrElse(exitCode, () => 0) === 0;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export const openBoard = Effect.fn("openBoard")(function* () {
  const { client, url } = yield* connectToServer;
  const { code } = yield* client.board.createCode();
  const link = new URL(`/#code=${code}`, url).href;

  yield* Console.log(
    `The board: ${link}\nThe link works once, for one minute.`,
  );

  if (!(yield* openInBrowser(link)))
    yield* Console.log("Segno cannot start a browser. Open the link yourself.");
});
