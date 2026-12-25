import { Config, Option, Redacted } from "effect";

/** The server reads these settings at its start and passes them to the workers. */
export const ModelSettings = Config.all({
  radiusApiKey: Config.option(Config.Redacted("SEGNO_RADIUS_API_KEY")),
});
export type ModelSettings = Config.Success<typeof ModelSettings>;

export const modelEnvironment = ({ radiusApiKey }: ModelSettings) =>
  Option.match(radiusApiKey, {
    onNone: () => ({}),
    onSome: (key) => ({ SEGNO_RADIUS_API_KEY: Redacted.value(key) }),
  });
