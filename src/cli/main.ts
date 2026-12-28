/** The program `segno`. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Option } from "effect";
import { Argument, Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { RunId } from "../api.ts";
import { checkWorkflow } from "./check-workflow.ts";
import { toUserError } from "./errors.ts";
import { openBoard } from "./board.ts";
import { cancelRun, showRun, showRuns } from "./runs.ts";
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

const runId = Argument.String("id").pipe(
  Argument.withSchema(RunId),
  Argument.withDescription("The ID of a run"),
);

const status = Command.make(
  "status",
  { id: Argument.optional(runId) },
  Effect.fn(
    function* ({ id }) {
      if (Option.isNone(id)) return yield* showRuns();

      yield* showRun(id.value);
    },
    Effect.mapError((error) => toUserError(error)),
  ),
).pipe(
  Command.withDescription(
    "Show one run, or the runs in progress and the last ended runs",
  ),
);

const cancel = Command.make("cancel", { id: runId }, ({ id }) =>
  cancelRun(id).pipe(Effect.mapError((error) => toUserError(error))),
).pipe(Command.withDescription("Cancel a run"));

const board = Command.make("board", {}, () =>
  openBoard().pipe(Effect.mapError((error) => toUserError(error))),
).pipe(Command.withDescription("Open the live board in the browser"));

const segno = Command.make("segno").pipe(
  Command.withDescription("Run workflows of agents and code"),
  Command.withSubcommands([
    setupCommand,
    serveCommand,
    check,
    board,
    status,
    cancel,
  ]),
);

Command.run(segno, { version: "0.0.0" }).pipe(
  Effect.provide(
    Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, settingsLayer),
  ),
  BunRuntime.runMain,
);
