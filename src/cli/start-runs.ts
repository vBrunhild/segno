import { Console, Effect, Schema } from "effect";
import { type ApiKeyChoice, RequestId, UnknownWorkflow } from "../api.ts";
import { buildWorkflow } from "../build-workflow.ts";
import { checkWorkflow } from "./check-workflow.ts";
import { printRun } from "./output.ts";
import { connectToServer } from "./server.ts";

export class NameNotUnique extends Schema.TaggedError<
  NameNotUnique,
  { readonly brand: unique symbol }
>()("NameNotUnique", {
  shortName: Schema.String,
  workflows: Schema.Array(Schema.String),
}) {}

const SOURCE = "cli";

const newRequestId = Effect.sync(() => RequestId.make(crypto.randomUUID()));

export const deploy = Effect.fn("deploy")(function* (name: string) {
  const { code } = yield* checkWorkflow(name);

  const { client } = yield* connectToServer;
  const deployment = yield* client.workflows.deploy({ payload: { code } });

  const version = deployment.version.slice(0, 12);
  yield* Console.log(
    deployment.changed
      ? `${deployment.name} is live with version ${version}`
      : `${deployment.name} was already live with version ${version}`,
  );
});

export const tryWorkflow = Effect.fn("tryWorkflow")(function* (options: {
  readonly name: string;
  readonly input: Schema.Json;
  readonly apiKeys: ApiKeyChoice;
}) {
  const { name, input, apiKeys } = options;
  const { code } = yield* buildWorkflow(name);

  const { client } = yield* connectToServer;
  const { run } = yield* client.runs.try({
    payload: {
      requestId: yield* newRequestId,
      code,
      input,
      source: SOURCE,
      apiKeys,
    },
  });

  yield* Console.log(
    "This code is not live, but the effects of the run are real.\n",
  );
  yield* printRun(run);
});

export const submit = Effect.fn("submit")(function* (options: {
  readonly name: string;
  readonly input: Schema.Json;
  readonly again: boolean;
  readonly apiKeys: ApiKeyChoice;
}) {
  const { name, input, again, apiKeys } = options;
  const { client } = yield* connectToServer;

  const live = (yield* client.workflows.list()).map(
    (workflow) => workflow.name,
  );
  const matches = live.filter(
    (fullName) => fullName === name || fullName.endsWith(`/${name}`),
  );
  const [workflow, ...others] = matches;
  if (workflow === undefined)
    return yield* new UnknownWorkflow({ workflow: name });
  if (others.length > 0)
    return yield* new NameNotUnique({ shortName: name, workflows: matches });

  const { run, created } = yield* client.runs.submit({
    payload: {
      requestId: yield* newRequestId,
      workflow,
      input,
      source: SOURCE,
      again,
      apiKeys,
    },
  });

  if (created) yield* Console.log("A run started.\n");
  else if (run.status === "succeeded")
    yield* Console.log(
      "This work is already done. To do it again, use --again.\n",
    );
  else yield* Console.log("This run already does the work.\n");

  yield* printRun(run);
});
