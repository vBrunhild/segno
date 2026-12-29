import { ConfigProvider, Console, Effect, Option, Redacted } from "effect";
import { Prompt } from "effect/cli";
import { readSecret, saveSecret, unlockKeyring } from "./keyring.ts";

const isEmpty = (secret: Redacted.Redacted) => Redacted.value(secret) === "";

const makeToken = () =>
  Redacted.make(crypto.getRandomValues(new Uint8Array(32)).toHex());

const setDatabase = Effect.fn("setDatabase")(function* () {
  // The NixOS module sets the address, and the environment has priority.
  const fixed = yield* ConfigProvider.fromEnv().load(["SEGNO_DATABASE_URL"]);
  if (fixed !== undefined) return;

  const saved = yield* readSecret("SEGNO_DATABASE_URL");
  const isSaved = Option.isSome(saved);

  const address = yield* Prompt.run(
    Prompt.Hidden({
      message: isSaved
        ? "Address of the database (empty keeps the saved address)"
        : "Address of the database, for example postgres://localhost/segno",
      validate: (value) =>
        value === "" && !isSaved
          ? Effect.fail("Segno needs a Postgres database")
          : Effect.succeed(value),
    }),
  );
  if (!isEmpty(address)) yield* saveSecret("SEGNO_DATABASE_URL", address);
});

export const setup = Effect.fn("setup")(function* () {
  // A locked keyring looks empty, and a new token would then replace the saved one.
  yield* unlockKeyring();

  yield* setDatabase();

  const token = yield* readSecret("SEGNO_TOKEN");
  if (Option.isNone(token)) yield* saveSecret("SEGNO_TOKEN", makeToken());

  yield* Console.log(
    'The settings are in the keyring. If the server runs, start it again.\nAgents need an API key: "segno key add <provider> <name>".',
  );
});
