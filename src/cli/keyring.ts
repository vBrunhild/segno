/** The secrets of Segno in the keyring of the desktop. */
import { Effect, Option, Redacted, Schema } from "effect";

export const SecretName = Schema.Literals([
  "SEGNO_TOKEN",
  "SEGNO_DATABASE_URL",
  "SEGNO_API_KEYS",
  // Earlier versions of Segno saved one key.
  "SEGNO_RADIUS_API_KEY",
]);
export type SecretName = typeof SecretName.Type;

export class KeyringFailed extends Schema.TaggedError<
  KeyringFailed,
  { readonly brand: unique symbol }
>()("KeyringFailed", { reason: Schema.String }) {}

const SERVICE = "segno";

const useKeyring = <A>(use: (keyring: typeof Bun.secrets) => Promise<A>) =>
  Effect.tryPromise({
    try: () => use(Bun.secrets),
    catch: (error) =>
      new KeyringFailed({
        reason: error instanceof Error ? error.message : String(error),
      }),
  });

/** A locked keyring answers like an empty one. */
export const readSecret = Effect.fn("readSecret")(function* (name: SecretName) {
  const value = yield* useKeyring((keyring) =>
    keyring.get({ service: SERVICE, name }),
  );

  return Option.fromNullOr(value).pipe(
    Option.map((secret) => Redacted.make(secret)),
  );
});

export const saveSecret = Effect.fn("saveSecret")(function* (
  name: SecretName,
  value: Redacted.Redacted,
) {
  yield* useKeyring((keyring) =>
    keyring.set({ service: SERVICE, name, value: Redacted.value(value) }),
  );
});

export const deleteSecret = Effect.fn("deleteSecret")(function* (
  name: SecretName,
) {
  yield* useKeyring((keyring) => keyring.delete({ service: SERVICE, name }));
});

/** The desktop asks the user to unlock the keyring for a write, but not for a read. */
export const unlockKeyring = Effect.fn("unlockKeyring")(function* () {
  const test = { service: SERVICE, name: "setup-check" };

  yield* useKeyring((keyring) => keyring.set({ ...test, value: "test" }));
  yield* useKeyring((keyring) => keyring.delete(test));
});
