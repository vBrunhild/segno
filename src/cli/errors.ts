import type { Config, PlatformError } from "effect";
import { CliError } from "effect/cli";
import type { BundleFailed } from "../api.ts";
import type { BuildFailed } from "../build-workflow.ts";
import type { TypesWrong } from "./check-workflow.ts";

type ExpectedError =
  | BuildFailed
  | BundleFailed
  | TypesWrong
  | Config.ConfigError
  | PlatformError.PlatformError;

function messageOf(error: ExpectedError): string {
  switch (error._tag) {
    case "BuildFailed":
    case "BundleFailed":
      return error.reason;

    case "TypesWrong":
      return `${error.workflow} has type errors`;

    case "ConfigError":
    case "PlatformError":
      return error.message;
  }
}

/** The program prints only the message, without a stack trace. */
export const toUserError = (error: ExpectedError) =>
  new CliError.UserError({ cause: error, userMessage: messageOf(error) });
