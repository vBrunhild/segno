/** The program `segno`. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer } from "effect";
import { Argument, Command } from "effect/cli";
import { checkWorkflow } from "./check-workflow.ts";
import { toUserError } from "./errors.ts";
import { serve } from "./serve.ts";
import { settingsLayer } from "./settings.ts";
import { setup } from "./setup.ts";

const workflowName = Argument.String("name").pipe(
  Argument.withDescription(
    "<repository>/<Name>, or only <Name> while one repository has it",
  ),
);

const check = Command.make("check", { name: workflowName }, ({ name }) =>
  checkWorkflow(name).pipe(
    Effect.flatMap((workflow) => Console.log(`${workflow.name} has no errors`)),
    Effect.mapError((error) => toUserError(error)),
  ),
).pipe(
  Command.withDescription("Find errors in a workflow, without starting a run"),
);

const setupCommand = Command.make("setup", {}, () =>
  setup().pipe(
    Effect.catchTag("KeyringFailed", (error) =>
      Effect.fail(toUserError(error)),
    ),
  ),
).pipe(
  Command.withDescription(
    "Save the secrets of Segno in the keyring of the desktop",
  ),
);

const serveCommand = Command.make("serve", {}, () =>
  serve.pipe(
    Effect.mapError((error) =>
      error._tag === "UserError" ? error : toUserError(error),
    ),
  ),
).pipe(Command.withDescription("Start the server"));

const segno = Command.make("segno").pipe(
  Command.withDescription("Run workflows of agents and code"),
  Command.withSubcommands([setupCommand, serveCommand, check]),
);

Command.run(segno, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.merge(BunServices.layer, settingsLayer)),
  BunRuntime.runMain,
);
