/** The HTTP API, shared by the server and its clients. */
import { Schema, SchemaTransformation } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";

export const RunId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("RunId"),
);
export type RunId = typeof RunId.Type;

export const RequestId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("RequestId"),
);
export type RequestId = typeof RequestId.Type;

// The pattern keeps a name inside its directory. Effect saves `Workflow/<name>` in 150 characters.
const NAME_PART = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,59}";

/** The full name `<repository>/<Name>`. */
export const WorkflowName = Schema.String.check(
  Schema.isPattern(new RegExp(`^${NAME_PART}/${NAME_PART}$`)),
).pipe(Schema.brand("WorkflowName"));
export type WorkflowName = typeof WorkflowName.Type;

/** The SHA-256 hash of the code of a bundle. */
export const WorkflowVersion = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/),
).pipe(Schema.brand("WorkflowVersion"));
export type WorkflowVersion = typeof WorkflowVersion.Type;

/** A workflow and the version that a new run uses. */
export const LiveWorkflow = Schema.Struct({
  name: WorkflowName,
  version: WorkflowVersion,
});
export type LiveWorkflow = typeof LiveWorkflow.Type;

export const Deployment = Schema.Struct({
  ...LiveWorkflow.fields,

  /** False if this version was already live. */
  changed: Schema.Boolean,
});
export type Deployment = typeof Deployment.Type;

export const RunStatus = Schema.Literals([
  "queued",
  "running",
  "suspended",
  "succeeded",
  "failed",
  "cancelled",
]);

/** In dollars. */
export const CostLimit = Schema.Finite.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("CostLimit"),
);
export type CostLimit = typeof CostLimit.Type;

export const ModelProvider = Schema.Literals(["anthropic", "radius"]);
export type ModelProvider = typeof ModelProvider.Type;

/** The provider is before the first `/`. The rest is the name that the provider uses. */
export const ModelName = Schema.TemplateLiteral([
  ModelProvider,
  "/",
  Schema.NonEmptyString,
]);
export type ModelName = typeof ModelName.Type;

export const KeyName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/),
).pipe(Schema.brand("KeyName"));
export type KeyName = typeof KeyName.Type;

/**
 * The name of the API key for each provider. Without a choice, a run uses the key `default`.
 * A struct alone ignores an unknown provider, and a typo would then use the wrong key.
 */
export const ApiKeyChoice = Schema.Record(Schema.String, Schema.String)
  .check(Schema.isPropertyNames(ModelProvider))
  .pipe(
    Schema.decodeTo(
      Schema.Struct({
        anthropic: Schema.optionalKey(KeyName),
        radius: Schema.optionalKey(KeyName),
      }),
      SchemaTransformation.passthroughSubtype(),
    ),
  );
export type ApiKeyChoice = typeof ApiKeyChoice.Type;

const agentTurn = {
  agent: Schema.String,
  ask: Schema.String,
  turn: Schema.Int,
};

/** What happened in a run. It has no prompts and no results of tools, because the steps have them. */
export const RunEvent = Schema.TaggedUnion({
  WorkerStarted: {},

  /** The exit code is null if a signal stopped the worker. */
  WorkerCrashed: { crashes: Schema.Int, exitCode: Schema.NullOr(Schema.Int) },
  Suspended: {},
  Ended: {
    status: Schema.Literals(["succeeded", "failed", "cancelled"]),
    failure: Schema.NullOr(Schema.String),
  },

  ApprovalRequested: { approval: Schema.String },
  ApprovalGiven: { approval: Schema.String },
  CancelRequested: {},
  StopRequested: {},
  PauseRequested: {},
  Resumed: {},
  DrainRequested: {},
  CostLimitReached: { cost: Schema.Finite, costLimit: CostLimit },
  CostLimitChanged: { costLimit: CostLimit },

  ChildRunStarted: { name: Schema.String, run: RunId },
  ChildRunRefused: { name: Schema.String, reason: Schema.String },

  StepStarted: { step: Schema.String },
  StepEnded: { step: Schema.String, failure: Schema.NullOr(Schema.String) },

  RequestStarted: { ...agentTurn, model: Schema.String },
  RequestEnded: {
    ...agentTurn,
    finishReason: Schema.String,
    cost: Schema.NullOr(Schema.Finite),
    inputTokens: Schema.NullOr(Schema.Finite),
    outputTokens: Schema.NullOr(Schema.Finite),
  },
  RequestFailed: { ...agentTurn, reason: Schema.String },

  /** The index is the place of the call in the reply of the model. */
  ToolStarted: { ...agentTurn, index: Schema.Int, tool: Schema.String },
  ToolEnded: {
    ...agentTurn,
    index: Schema.Int,
    tool: Schema.String,
    isFailure: Schema.Boolean,
  },

  LogWritten: {
    level: Schema.String,
    message: Schema.String,
    annotations: Schema.Record(Schema.String, Schema.String),
  },
});
export type RunEvent = typeof RunEvent.Type;

/** The first event of a run has the number 1. */
const EventNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2 ** 31 - 1 }),
);

export const SavedRunEvent = Schema.Struct({
  number: EventNumber,
  createdAt: Schema.DateTimeUtcFromString,
  event: RunEvent,
});
export type SavedRunEvent = typeof SavedRunEvent.Type;

export const RunSummary = Schema.Struct({
  id: RunId,

  /** The run that started this one. */
  parentId: Schema.NullOr(RunId),

  /** Its name in the parent. */
  name: Schema.NullOr(Schema.String),
  workflow: Schema.String,

  /** True if the run uses code that was not deployed for it. */
  isTrial: Schema.Boolean,
  apiKeys: ApiKeyChoice,
  attempt: Schema.Int,
  status: RunStatus,

  /** A paused run starts no new work. While its status is `running`, its current work ends first. */
  isPaused: Schema.Boolean,

  /** Drain: the run finishes its current work, starts no new work and succeeds. */
  drain: Schema.Literals(["unsupported", "possible", "requested"]),

  /** How a run in progress was told to end. A stop also interrupts the current work. */
  endRequest: Schema.NullOr(Schema.Literals(["cancel", "stop"])),

  /** The approvals that a run in progress waits for, oldest first. */
  pendingApprovals: Schema.Array(Schema.String),

  /** The child runs that a suspended run waits for. Any of them continues it. */
  awaitedRuns: Schema.Array(
    Schema.Struct({
      /** Its name in the parent. */
      name: Schema.String,

      /** Null until the server starts it. */
      id: Schema.NullOr(RunId),
    }),
  ),

  /** When the next timer of a suspended run ends. */
  wakesAt: Schema.NullOr(Schema.DateTimeUtcFromString),

  /** The last event of a running run, without logs. */
  lastEvent: Schema.NullOr(SavedRunEvent),

  /** The known cost of the model requests in dollars. */
  cost: Schema.Finite,

  /** False while a request runs, and after one that ended without a known cost. */
  isCostComplete: Schema.Boolean,

  /** A suspended run with at least this cost waits for a higher limit. */
  costLimit: CostLimit,
  createdAt: Schema.DateTimeUtcFromString,
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type RunSummary = typeof RunSummary.Type;

const WidgetText = Schema.String.check(Schema.isMaxLength(300));

export const WidgetCell = Schema.TaggedUnion({
  Text: { text: WidgetText },
  Number: { value: Schema.Finite },
  Dollars: { amount: Schema.Finite },
  Time: { at: Schema.DateTimeUtcFromString },

  /** A child run, with its name in this run. */
  Run: { name: Schema.String },
});
export type WidgetCell = typeof WidgetCell.Type;

/** What a workflow shows on the page of its run. It is data, because the board must stay safe. */
export const Widget = Schema.TaggedUnion({
  Counts: {
    items: Schema.Array(
      Schema.Struct({
        label: WidgetText,
        value: Schema.Finite,

        /** True if a person must do something about it. */
        needsAttention: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(12)),
  },
  Progress: {
    label: WidgetText,
    value: Schema.Finite,
    limit: Schema.Finite.check(Schema.isGreaterThan(0)),
    unit: Schema.Literals(["count", "dollars"]),
  },
  Table: {
    columns: Schema.Array(WidgetText).check(Schema.isMaxLength(8)),
    rows: Schema.Array(Schema.Array(WidgetCell)).check(Schema.isMaxLength(100)),

    /** The number of rows that the workflow had but that are not in `rows`. */
    hiddenRows: Schema.Int,
  },
});
export type Widget = typeof Widget.Type;

export const WidgetName = Schema.String.check(
  Schema.isPattern(/^[\w .-]{1,60}$/),
);

export const Run = Schema.Struct({
  ...RunSummary.fields,

  /** In the order in which the workflow first showed them. */
  widgets: Schema.Array(Schema.Struct({ name: WidgetName, widget: Widget })),
  input: Schema.Json,

  /** What the workflow returned, if the run succeeded. */
  result: Schema.NullOr(Schema.Json),

  /** The reason, if the run failed or was cancelled. */
  failure: Schema.NullOr(Schema.String),
});
export type Run = typeof Run.Type;

export const ConversationPart = Schema.TaggedUnion({
  Text: { text: Schema.String },
  Reasoning: { text: Schema.String },

  /** The result is null if Segno did not save one, for example for the call `answer`. */
  ToolCall: {
    tool: Schema.String,
    params: Schema.Json,
    result: Schema.NullOr(
      Schema.Struct({ isFailure: Schema.Boolean, value: Schema.Json }),
    ),
  },

  /** A part in a format that this version of Segno does not know. */
  Other: { value: Schema.Json },
});
export type ConversationPart = typeof ConversationPart.Type;

/** What a workflow asked an agent with one `ask`, and what the agent did. */
export const Conversation = Schema.Struct({
  /** Null if the prompt was not saved. */
  prompt: Schema.NullOr(Schema.String),
  turns: Schema.Array(
    Schema.Struct({
      turn: Schema.Int,
      parts: Schema.Array(ConversationPart),
    }),
  ),
});
export type Conversation = typeof Conversation.Type;

export const Submission = Schema.Struct({
  /** A retry with the same ID returns the same run. */
  requestId: RequestId,

  workflow: WorkflowName,
  input: Schema.Json,

  /** The program that sends the task, for example `cli`. */
  source: Schema.NonEmptyString,

  /** Start a new run although the last run for the same work succeeded. */
  again: Schema.Boolean,

  /** A run that already does the work keeps its own keys. */
  apiKeys: Schema.optionalKey(ApiKeyChoice),
});
export type Submission = typeof Submission.Type;

/** A run of code that is not live. It always starts a new run. */
export const Trial = Schema.Struct({
  requestId: Submission.fields.requestId,
  code: Schema.NonEmptyString,
  input: Submission.fields.input,
  source: Submission.fields.source,
  apiKeys: Submission.fields.apiKeys,
});
export type Trial = typeof Trial.Type;

export class Unauthorized extends Schema.TaggedError<
  Unauthorized,
  { readonly brand: unique symbol }
>()("Unauthorized", {}, { httpApiStatus: 401 }) {}

export class UnknownWorkflow extends Schema.TaggedError<
  UnknownWorkflow,
  { readonly brand: unique symbol }
>()("UnknownWorkflow", { workflow: Schema.String }, { httpApiStatus: 422 }) {}

export class InvalidInput extends Schema.TaggedError<
  InvalidInput,
  { readonly brand: unique symbol }
>()(
  "InvalidInput",
  { workflow: Schema.String, reason: Schema.String },
  { httpApiStatus: 422 },
) {}

export class UnknownApiKey extends Schema.TaggedError<
  UnknownApiKey,
  { readonly brand: unique symbol }
>()(
  "UnknownApiKey",
  {
    provider: ModelProvider,
    key: KeyName,
    saved: Schema.Array(Schema.String),
  },
  { httpApiStatus: 422 },
) {}

/** The code of the workflow does not work, for example because it throws when it loads. */
export class BundleFailed extends Schema.TaggedError<
  BundleFailed,
  { readonly brand: unique symbol }
>()("BundleFailed", { reason: Schema.String }, { httpApiStatus: 422 }) {}

export class RunNotFound extends Schema.TaggedError<
  RunNotFound,
  { readonly brand: unique symbol }
>()("RunNotFound", { id: RunId }, { httpApiStatus: 404 }) {}

export class RunEnded extends Schema.TaggedError<
  RunEnded,
  { readonly brand: unique symbol }
>()("RunEnded", { id: RunId, status: RunStatus }, { httpApiStatus: 409 }) {}

export class ControlNotPossible extends Schema.TaggedError<
  ControlNotPossible,
  { readonly brand: unique symbol }
>()(
  "ControlNotPossible",
  { id: RunId, reason: Schema.Literals(["ending", "drain unsupported"]) },
  { httpApiStatus: 409 },
) {}

/** The run did not ask for an approval with this name. */
export class ApprovalNotFound extends Schema.TaggedError<
  ApprovalNotFound,
  { readonly brand: unique symbol }
>()(
  "ApprovalNotFound",
  { id: RunId, approval: Schema.String },
  { httpApiStatus: 404 },
) {}

export class Authorization extends HttpApiMiddleware.Service<Authorization>()(
  "segno/api/Authorization",
  {
    requiredForClient: true,
    security: { bearer: HttpApiSecurity.bearer },
    error: Unauthorized,
  },
) {}

export class Api extends HttpApi.make("segno").add(
  HttpApiGroup.make("board")
    .add(
      HttpApiEndpoint.post("createCode", "/codes", {
        success: Schema.Struct({ code: Schema.String }),
      }).middleware(Authorization),
      /** Needs no token, because the browser gets it here. */
      HttpApiEndpoint.post("signIn", "/sign-in", {
        payload: Schema.Struct({ code: Schema.String }),
        success: HttpApiSchema.WithHeaders(
          Schema.Struct({ token: Schema.String }),
          { "cache-control": Schema.Literal("no-store") },
        ),
        error: Unauthorized,
      }),
    )
    .prefix("/board"),
  HttpApiGroup.make("workflows")
    .add(
      HttpApiEndpoint.post("deploy", "/deploy", {
        payload: Schema.Struct({ code: Schema.NonEmptyString }),
        success: Deployment,
        error: BundleFailed,
      }),
      HttpApiEndpoint.get("list", "/", {
        success: Schema.Array(LiveWorkflow),
      }),
    )
    .middleware(Authorization)
    .prefix("/workflows"),
  HttpApiGroup.make("runs")
    .add(
      HttpApiEndpoint.post("submit", "/", {
        payload: Submission,
        success: Schema.Struct({ run: Run, created: Schema.Boolean }),
        error: [UnknownWorkflow, InvalidInput, UnknownApiKey, BundleFailed],
      }),
      HttpApiEndpoint.post("try", "/try", {
        payload: Trial,
        success: Schema.Struct({ run: Run, created: Schema.Boolean }),
        error: [InvalidInput, UnknownApiKey, BundleFailed],
      }),
      HttpApiEndpoint.get("list", "/", { success: Schema.Array(RunSummary) }),
      HttpApiEndpoint.get("get", "/:id", {
        params: { id: RunId },
        success: Run,
        error: RunNotFound,
      }),
      /** At most 1000 events, oldest first. Ask again after the last number for more. */
      HttpApiEndpoint.get("events", "/:id/events", {
        params: { id: RunId },
        query: {
          after: Schema.optionalKey(
            Schema.FiniteFromString.pipe(Schema.decodeTo(EventNumber)),
          ),
        },
        success: Schema.Array(SavedRunEvent),
        error: RunNotFound,
      }),
      HttpApiEndpoint.get("conversation", "/:id/conversation", {
        params: { id: RunId },
        query: { agent: Schema.String, ask: Schema.String },
        success: Conversation,
        error: RunNotFound,
      }),
      HttpApiEndpoint.post("approve", "/:id/approve", {
        params: { id: RunId },
        payload: Schema.Struct({ approval: Schema.NonEmptyString }),
        error: [RunNotFound, RunEnded, ApprovalNotFound],
      }),
      HttpApiEndpoint.post("setCostLimit", "/:id/cost-limit", {
        params: { id: RunId },
        payload: Schema.Struct({ costLimit: CostLimit }),
        error: [RunNotFound, RunEnded],
      }),
      /** Also pauses the child runs in progress. */
      HttpApiEndpoint.post("pause", "/:id/pause", {
        params: { id: RunId },
        error: [RunNotFound, RunEnded, ControlNotPossible],
      }),
      /** Also resumes the child runs. */
      HttpApiEndpoint.post("resume", "/:id/resume", {
        params: { id: RunId },
        error: [RunNotFound, RunEnded],
      }),
      HttpApiEndpoint.post("drain", "/:id/drain", {
        params: { id: RunId },
        error: [RunNotFound, RunEnded, ControlNotPossible],
      }),
      HttpApiEndpoint.post("cancel", "/:id/cancel", {
        params: { id: RunId },
        error: [RunNotFound, RunEnded],
      }),
      HttpApiEndpoint.post("stop", "/:id/stop", {
        params: { id: RunId },
        error: [RunNotFound, RunEnded],
      }),
    )
    .middleware(Authorization)
    .prefix("/runs"),
) {}
