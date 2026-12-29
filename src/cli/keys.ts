/** The API keys in the keyring. No command shows the text of a key. */
import {
  ConfigProvider,
  Console,
  Effect,
  Option,
  Redacted,
  Schema,
} from "effect";
import { Prompt } from "effect/cli";
import { type KeyName, ModelProvider } from "../api.ts";
import {
  decodeApiKeys,
  DEFAULT_KEY,
  readApiKeys,
  SavedApiKeys,
} from "../server/api-keys.ts";
import {
  deleteSecret,
  readSecret,
  saveSecret,
  unlockKeyring,
} from "./keyring.ts";

export interface NamedKey {
  readonly provider: ModelProvider;
  readonly name: KeyName;
}

export class NoSuchKey extends Schema.TaggedError<
  NoSuchKey,
  { readonly brand: unique symbol }
>()("NoSuchKey", { provider: ModelProvider, key: Schema.String }) {}

const encodeKeys = Schema.encodeEffect(Schema.fromJsonString(SavedApiKeys));

const readKeyring = Effect.fn("readKeyring")(function* () {
  // A locked keyring looks empty, and the next write would then delete the other keys.
  yield* unlockKeyring();

  const json = yield* readSecret("SEGNO_API_KEYS");

  return Option.isNone(json) ? {} : yield* decodeApiKeys(json.value);
});

const saveKeyring = Effect.fn("saveKeyring")(function* (keys: SavedApiKeys) {
  const json = yield* Effect.orDie(encodeKeys(keys));

  yield* saveSecret("SEGNO_API_KEYS", Redacted.make(json));
});

export const addKey = Effect.fn("addKey")(function* ({
  provider,
  name,
}: NamedKey) {
  const saved = yield* readKeyring();

  const key = yield* Prompt.run(
    Prompt.Hidden({
      message: `API key ${provider}/${name}`,
      validate: (value) =>
        value.trim() === ""
          ? Effect.fail("The key is empty")
          : Effect.succeed(value.trim()),
    }),
  );

  yield* saveKeyring({
    ...saved,
    [provider]: { ...saved[provider], [name]: Redacted.value(key) },
  });
  yield* Console.log(`Saved the key ${provider}/${name}. New workers use it.`);
});

export const removeKey = Effect.fn("removeKey")(function* ({
  provider,
  name,
}: NamedKey) {
  const saved = yield* readKeyring();
  const { [name]: removed, ...others } = saved[provider] ?? {};

  // The only key of a Segno without named keys.
  const isOldKey = provider === "radius" && name === DEFAULT_KEY;
  const oldKey = isOldKey
    ? yield* readSecret("SEGNO_RADIUS_API_KEY")
    : Option.none();

  if (removed === undefined && Option.isNone(oldKey))
    return yield* new NoSuchKey({ provider, key: name });

  yield* saveKeyring({ ...saved, [provider]: others });
  if (Option.isSome(oldKey)) yield* deleteSecret("SEGNO_RADIUS_API_KEY");

  yield* Console.log(`Removed the key ${provider}/${name}.`);
});

export const listKeys = Effect.fn("listKeys")(function* () {
  const saved = yield* readApiKeys(yield* ConfigProvider.ConfigProvider);

  const names = ModelProvider.literals.flatMap((provider) =>
    Object.keys(saved[provider] ?? {}).map((name) => `${provider}/${name}`),
  );

  yield* Console.log(
    names.length === 0
      ? 'No API keys. Add one with "segno key add <provider> <name>".'
      : names.join("\n"),
  );
});
