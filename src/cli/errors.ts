import type { Config, PlatformError, Schema } from "effect";
import { CliError } from "effect/cli";
import type { HttpClientError, HttpServerError } from "effect/http";
import type { Migrator, SqlError } from "effect/sql";
import type {
  BundleFailed,
  ControlNotPossible,
  InvalidInput,
  RunEnded,
  RunNotFound,
  Unauthorized,
  UnknownApiKey,
  UnknownWorkflow,
} from "../api.ts";
import type { BuildFailed } from "../build-workflow.ts";
import type { TypesWrong } from "./check-workflow.ts";
import type { ApiKeysInvalid } from "../server/api-keys.ts";
import type { KeyringFailed } from "./keyring.ts";
import type { NoSuchKey } from "./keys.ts";
import type { NameNotUnique } from "./start-runs.ts";

type ExpectedError =
  | BuildFailed
  | BundleFailed
  | TypesWrong
  | KeyringFailed
  | ApiKeysInvalid
  | NoSuchKey
  | Config.ConfigError
  | PlatformError.PlatformError
  | SqlError.SqlError
  | Migrator.MigrationError
  | HttpServerError.ServeError
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | Unauthorized
  | UnknownWorkflow
  | UnknownApiKey
  | NameNotUnique
  | InvalidInput
  | RunNotFound
  | RunEnded
  | ControlNotPossible;

function unansweredMessage({
  request,
  response,
}: HttpClientError.HttpClientError) {
  const { origin } = new URL(request.url);

  return response === undefined
    ? `No answer from the server at ${origin}. Is "segno serve" running?`
    : `The server at ${origin} gave an unexpected answer with status ${response.status}. It may still start, or it has another version of Segno.`;
}

function messageOf(error: ExpectedError): string {
  switch (error._tag) {
    case "BuildFailed":
    case "BundleFailed":
      return error.reason;

    case "TypesWrong":
      return `${error.workflow} has type errors`;

    case "KeyringFailed":
      return `Cannot use the keyring: ${error.reason}\nWithout a keyring, set SEGNO_TOKEN, SEGNO_DATABASE_URL and SEGNO_API_KEYS in the environment.`;

    case "ApiKeysInvalid":
      return error.message;

    case "NoSuchKey":
      return `No saved key has the name ${error.provider}/${error.key}`;

    case "UnknownApiKey":
      return error.saved.length === 0
        ? `No API key for ${error.provider} is saved. Run "segno key add ${error.provider} ${error.key}" first.`
        : `No API key for ${error.provider} has the name ${error.key}. Saved names: ${error.saved.join(", ")}`;

    case "ConfigError":
      return `Missing or invalid setting: ${error.message}\nIf a secret is missing, unlock the keyring or run "segno setup".`;

    // The message has no address, because an address can contain a password.
    case "SqlError":
      return `Cannot use Postgres. Check SEGNO_DATABASE_URL: ${error.message}`;

    case "MigrationError":
      return `Cannot update the tables of Segno: ${error.message}`;

    case "ServeError":
      return `Cannot use the address in SEGNO_HOST: ${String(error.cause)}`;

    case "HttpClientError":
      return unansweredMessage(error);

    case "SchemaError":
      return `The server gave an unexpected answer. It may have another version of Segno: ${error.message}`;

    case "Unauthorized":
      return "The server refused the token. SEGNO_TOKEN in the environment or the keyring is not the token of the server. If you changed the token, start the server again.";

    case "UnknownWorkflow":
      return `No live workflow has the name ${error.workflow}. Run "segno deploy ${error.workflow}" first.`;

    case "NameNotUnique":
      return `Several workflows have the name ${error.shortName}. Use one of these names:\n${error.workflows.join("\n")}`;

    case "InvalidInput":
      return `${error.workflow} does not accept this input: ${error.reason}`;

    case "RunNotFound":
      return `No run has the ID ${error.id}`;

    case "RunEnded":
      return `The run ${error.id} already ended with the status "${error.status}"`;

    case "ControlNotPossible":
      return error.reason === "ending"
        ? `The run ${error.id} is already ending`
        : `The workflow of the run ${error.id} does not support drain`;

    case "PlatformError":
      return error.message;
  }
}

/** The program prints only the message, without a stack trace. */
export const toUserError = (error: ExpectedError) =>
  new CliError.UserError({ cause: error, userMessage: messageOf(error) });
