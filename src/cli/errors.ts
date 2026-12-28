import type { Config, PlatformError } from "effect";
import { CliError } from "effect/cli";
import type { HttpServerError } from "effect/http";
import type { Migrator, SqlError } from "effect/sql";
import type { BundleFailed } from "../api.ts";
import type { BuildFailed } from "../build-workflow.ts";
import type { TypesWrong } from "./check-workflow.ts";
import type { KeyringFailed } from "./keyring.ts";

type ExpectedError =
  | BuildFailed
  | BundleFailed
  | TypesWrong
  | KeyringFailed
  | Config.ConfigError
  | PlatformError.PlatformError
  | SqlError.SqlError
  | Migrator.MigrationError
  | HttpServerError.ServeError;

function messageOf(error: ExpectedError): string {
  switch (error._tag) {
    case "BuildFailed":
    case "BundleFailed":
      return error.reason;

    case "TypesWrong":
      return `${error.workflow} has type errors`;

    case "KeyringFailed":
      return `Cannot use the keyring: ${error.reason}\nWithout a keyring, set SEGNO_TOKEN, SEGNO_DATABASE_URL and SEGNO_RADIUS_API_KEY in the environment.`;

    case "ConfigError":
      return `Missing or invalid setting: ${error.message}\nIf a secret is missing, unlock the keyring or run "segno setup".`;

    // The message has no address, because an address can contain a password.
    case "SqlError":
      return `Cannot use Postgres. Check SEGNO_DATABASE_URL: ${error.message}`;

    case "MigrationError":
      return `Cannot update the tables of Segno: ${error.message}`;

    case "ServeError":
      return `Cannot use the address in SEGNO_HOST: ${String(error.cause)}`;

    case "PlatformError":
      return error.message;
  }
}

/** The program prints only the message, without a stack trace. */
export const toUserError = (error: ExpectedError) =>
  new CliError.UserError({ cause: error, userMessage: messageOf(error) });
