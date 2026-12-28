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

const setRadiusKey = Effect.fn("setRadiusKey")(function* () {
  const saved = yield* readSecret("SEGNO_RADIUS_API_KEY");
  const isSaved = Option.isSome(saved);

  const key = yield* Prompt.run(
    Prompt.Hidden({
      message: isSaved
        ? "API key of Radius (empty keeps the saved key)"
        : "API key of Radius (empty for no key)",
    }),
  );
  if (!isEmpty(key)) return yield* saveSecret("SEGNO_RADIUS_API_KEY", key);

  if (!isSaved)
    yield* Console.log("Without a key for Radius, agents cannot call a model.");
});

export const setup = Effect.fn("setup")(function* () {
  // A locked keyring looks empty, and a new token would then replace the saved one.
  yield* unlockKeyring();

  yield* setDatabase();
  yield* setRadiusKey();

  const token = yield* readSecret("SEGNO_TOKEN");
  if (Option.isNone(token)) yield* saveSecret("SEGNO_TOKEN", makeToken());

  yield* Console.log(
    "The settings are in the keyring. If the server runs, start it again.",
  );
});
