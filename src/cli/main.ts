/** The program `segno`. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ApiKeyChoice, KeyName, ModelProvider, RunId } from "../api.ts";
import { checkWorkflow } from "./check-workflow.ts";
import { toUserError } from "./errors.ts";
import { openBoard } from "./board.ts";
import {
  cancelRun,
  drainRun,
  pauseRun,
  resumeRun,
  showRun,
  showRuns,
  stopRun,
} from "./runs.ts";
import { addKey, listKeys, removeKey } from "./keys.ts";
import { serve } from "./serve.ts";
import { settingsLayer } from "./settings.ts";
import { setup } from "./setup.ts";
import { deploy, submit, tryWorkflow } from "./start-runs.ts";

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

const workflowInput = Argument.String("input").pipe(
  Argument.withSchema(Schema.fromJsonString(Schema.Json)),
  Argument.withDescription("The input of the workflow as JSON"),
);

const apiKeys = Flag.KeyValuePair("key").pipe(
  Flag.withDefault({}),
  Flag.withSchema(ApiKeyChoice),
  Flag.withDescription(
    "The API key for a provider, for example radius=work. Without it, the run uses the key with the name default",
  ),
);

const deployCommand = Command.make(
  "deploy",
  { name: workflowName },
  ({ name }) =>
    deploy(name).pipe(Effect.mapError((error) => toUserError(error))),
).pipe(Command.withDescription("Check a workflow and make it live"));

const tryCommand = Command.make(
  "try",
  { name: workflowName, input: workflowInput, apiKeys },
  (options) =>
    tryWorkflow(options).pipe(Effect.mapError((error) => toUserError(error))),
).pipe(
  Command.withDescription(
    "Start a run with code that is not live, without a check of its types",
  ),
);

const submitCommand = Command.make(
  "submit",
  {
    name: workflowName,
    input: workflowInput,
    apiKeys,
    again: Flag.Boolean("again").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Start a new run although this work is done"),
    ),
  },
  (options) =>
    submit(options).pipe(Effect.mapError((error) => toUserError(error))),
).pipe(Command.withDescription("Start a run of a live workflow"));

const namedKey = {
  provider: Argument.Literals("provider", ModelProvider.literals),
  name: Argument.String("name").pipe(
    Argument.withSchema(KeyName),
    Argument.withDescription("Lower case letters, digits and hyphens"),
  ),
};

const key = Command.make("key").pipe(
  Command.withDescription("Manage the API keys of the model providers"),
  Command.withSubcommands([
    Command.make("add", namedKey, (options) =>
      addKey(options).pipe(
        Effect.mapError((error) =>
          error._tag === "QuitError" ? error : toUserError(error),
        ),
      ),
    ).pipe(Command.withDescription("Save a key, or replace it")),
    Command.make("list", {}, () =>
      listKeys().pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(Command.withDescription("Show the names of the keys")),
    Command.make("remove", namedKey, (options) =>
      removeKey(options).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(Command.withDescription("Delete a key")),
  ]),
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

const run = Command.make("run").pipe(
  Command.withDescription("Control a run in progress"),
  Command.withSubcommands([
    Command.make("pause", { id: runId }, ({ id }) =>
      pauseRun(id).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(
      Command.withDescription(
        "Finish the current model request or command, then start nothing new",
      ),
    ),
    Command.make("resume", { id: runId }, ({ id }) =>
      resumeRun(id).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(Command.withDescription("Continue a paused run")),
    Command.make("drain", { id: runId }, ({ id }) =>
      drainRun(id).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(
      Command.withDescription(
        "Finish the current work of the workflow and start no new work",
      ),
    ),
    Command.make("cancel", { id: runId }, ({ id }) =>
      cancelRun(id).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(Command.withDescription("End a run after its current step")),
    Command.make("stop", { id: runId }, ({ id }) =>
      stopRun(id).pipe(Effect.mapError((error) => toUserError(error))),
    ).pipe(Command.withDescription("End a run and interrupt its current step")),
  ]),
);

const board = Command.make("board", {}, () =>
  openBoard().pipe(Effect.mapError((error) => toUserError(error))),
).pipe(Command.withDescription("Open the live board in the browser"));

const segno = Command.make("segno").pipe(
  Command.withDescription("Run workflows of agents and code"),
  Command.withSubcommands([
    setupCommand,
    key,
    serveCommand,
    check,
    tryCommand,
    deployCommand,
    submitCommand,
    board,
    status,
    run,
  ]),
);

Command.run(segno, { version: "0.0.0" }).pipe(
  Effect.provide(
    Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, settingsLayer),
  ),
  BunRuntime.runMain,
);
