import { Config, Schema } from "effect";
import { ModelSettings } from "../agent/settings.ts";
import { VmSettings } from "../vm/settings.ts";

/** Read once at the start, so a missing or invalid setting stops the server. */
export const Settings = Config.all({
  token: Config.schema(
    Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(16))),
    "SEGNO_TOKEN",
  ),
  databaseUrl: Config.Redacted("SEGNO_DATABASE_URL"),
  hostname: Config.NonEmptyString("SEGNO_HOST").pipe(
    Config.withDefault("127.0.0.1"),
  ),
  port: Config.schema(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 0, maximum: 65535 }),
    ),
    "SEGNO_PORT",
  ).pipe(Config.withDefault(4747)),
  vms: VmSettings,
  models: ModelSettings,
});
