/** The program `segno`. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { Argument, Command } from "effect/cli";
import { checkWorkflow } from "./check-workflow.ts";
import { toUserError } from "./errors.ts";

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

const segno = Command.make("segno").pipe(
  Command.withDescription("Run workflows of agents and code"),
  Command.withSubcommands([check]),
);

Command.run(segno, { version: "0.0.0" }).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
