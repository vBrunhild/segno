import { Config, Option, Redacted, Schema } from "effect";

const ModelNames = Schema.Record(Schema.String, Schema.NonEmptyString);

/** The server checks these settings at its start and passes them to the workers. */
export const ModelSettings = Config.all({
  /** The names of the agents and their models. */
  agents: Config.schema(
    Schema.fromJsonString(ModelNames),
    "SEGNO_AGENT_MODELS",
  ).pipe(Config.withDefault<typeof ModelNames.Type>({})),

  radiusApiKey: Config.option(Config.Redacted("SEGNO_RADIUS_API_KEY")),
});
export type ModelSettings = Config.Success<typeof ModelSettings>;

export const modelEnvironment = ({ agents, radiusApiKey }: ModelSettings) => ({
  SEGNO_AGENT_MODELS: JSON.stringify(agents),
  ...(Option.isSome(radiusApiKey) && {
    SEGNO_RADIUS_API_KEY: Redacted.value(radiusApiKey.value),
  }),
});
