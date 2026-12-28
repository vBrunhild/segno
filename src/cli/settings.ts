import {
  Config,
  ConfigProvider,
  Effect,
  Option,
  Redacted,
  Schema,
} from "effect";
import { readSecret, SecretName } from "./keyring.ts";

const isSecretName = Schema.is(SecretName);

const keyring = ConfigProvider.make(
  Effect.fn("keyring")(function* ([name, ...rest]) {
    if (!isSecretName(name) || rest.length > 0) return undefined;

    const secret = yield* readSecret(name).pipe(
      Effect.mapError(
        ({ reason }) =>
          new ConfigProvider.SourceError({
            message: `Cannot read ${name} from the keyring: ${reason}`,
          }),
      ),
    );

    return Option.match(secret, {
      onNone: () => undefined,
      onSome: (value) => ConfigProvider.makeValue(Redacted.value(value)),
    });
  }),
);

export const ClientSettings = Config.all({
  token: Config.Redacted("SEGNO_TOKEN"),
  url: Config.URL("SEGNO_URL").pipe(
    Config.withDefault(new URL("http://127.0.0.1:4747")),
  ),
});

/** The environment has priority over the keyring. */
export const settingsLayer = ConfigProvider.layer(
  Effect.gen(function* () {
    const environment = ConfigProvider.fromEnv();

    // A server without a desktop has its secrets in the environment and no keyring.
    const token = yield* environment.load(["SEGNO_TOKEN"]);

    return token === undefined
      ? ConfigProvider.orElse(environment, keyring)
      : environment;
  }),
);
