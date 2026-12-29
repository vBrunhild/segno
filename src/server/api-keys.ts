/** The API keys that the owner saved, and the ones that a run uses. */
import {
  Config,
  type ConfigProvider,
  Effect,
  Option,
  Record,
  Redacted,
  Schema,
} from "effect";
import { KEY_SETTING } from "../agent/settings.ts";
import {
  type ApiKeyChoice,
  KeyName,
  ModelProvider,
  UnknownApiKey,
} from "../api.ts";

const NamedKeys = Schema.Record(KeyName, Schema.NonEmptyString);

export const SavedApiKeys = Schema.Struct({
  anthropic: Schema.optionalKey(NamedKeys),
  radius: Schema.optionalKey(NamedKeys),
});
export type SavedApiKeys = typeof SavedApiKeys.Type;

export class ApiKeysInvalid extends Schema.TaggedError<
  ApiKeysInvalid,
  { readonly brand: unique symbol }
>()("ApiKeysInvalid", {}) {
  override get message() {
    return "SEGNO_API_KEYS is not JSON with named keys for each provider";
  }
}

export type ReadApiKeys = Effect.Effect<
  SavedApiKeys,
  ApiKeysInvalid | Config.ConfigError
>;

export const DEFAULT_KEY = KeyName.make("default");

const Saved = Config.all({
  // A locked keyring looks empty. The token is always saved, so without it the keys are not known.
  token: Config.Redacted("SEGNO_TOKEN"),
  keys: Config.option(Config.Redacted("SEGNO_API_KEYS")),
  /** The only key of a Segno without named keys. */
  radiusKey: Config.option(Config.Redacted("SEGNO_RADIUS_API_KEY")),
});

/** Reads the keys again each time, so a new key needs no restart of the server. */
export const readApiKeys = Effect.fn("readApiKeys")(function* (
  provider: ConfigProvider.ConfigProvider,
) {
  const { keys, radiusKey } = yield* Saved.parse(provider);
  const saved = Option.isNone(keys) ? {} : yield* decodeApiKeys(keys.value);

  if (Option.isNone(radiusKey)) return saved;

  return {
    ...saved,
    radius: {
      [DEFAULT_KEY]: Redacted.value(radiusKey.value),
      ...saved.radius,
    },
  };
});

/** The error has no details, because they could contain a key. */
export const decodeApiKeys = (json: Redacted.Redacted) =>
  Schema.decodeEffect(Schema.fromJsonString(SavedApiKeys), {
    onExcessProperty: "error",
  })(Redacted.value(json)).pipe(Effect.mapError(() => new ApiKeysInvalid()));

export const requireApiKeys = Effect.fn("requireApiKeys")(function* (
  saved: SavedApiKeys,
  choice: ApiKeyChoice,
) {
  for (const provider of ModelProvider.literals) {
    const name = choice[provider];
    const keys = saved[provider] ?? {};

    if (name !== undefined && !Record.has(keys, name))
      return yield* new UnknownApiKey({
        provider,
        key: name,
        saved: Object.keys(keys),
      });
  }
});

/** The settings of a worker. A provider without a key has no setting. */
export const apiKeySettings = (saved: SavedApiKeys, choice: ApiKeyChoice) =>
  Object.fromEntries(
    ModelProvider.literals.flatMap((provider) =>
      Option.match(
        Record.get(saved[provider] ?? {}, choice[provider] ?? DEFAULT_KEY),
        {
          onNone: () => [],
          onSome: (key) => [[KEY_SETTING[provider], key] as const],
        },
      ),
    ),
  );
