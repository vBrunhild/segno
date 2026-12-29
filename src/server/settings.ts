import { Config, Schema } from "effect";
import { ModelSettings } from "../agent/settings.ts";
import { CostLimit } from "../api.ts";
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
  costLimit: Config.schema(CostLimit, "SEGNO_COST_LIMIT").pipe(
    Config.withDefault(CostLimit.make(5)),
  ),
  maxActiveRuns: Config.schema(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
    ),
    "SEGNO_MAX_ACTIVE_RUNS",
  ).pipe(Config.withDefault(3)),
  vms: VmSettings,
  models: ModelSettings,
});
