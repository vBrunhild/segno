/** The HTTP API, shared by the server and its clients. */
import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSecurity,
} from "effect/http-api";

export const RunId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("RunId"),
);
export type RunId = typeof RunId.Type;

export const RunStatus = Schema.Literals([
  "queued",
  "running",
  "suspended",
  "succeeded",
  "failed",
  "cancelled",
]);

export const Run = Schema.Struct({
  id: RunId,
  workflow: Schema.String,
  attempt: Schema.Int,
  status: RunStatus,
  input: Schema.Json,
  createdAt: Schema.DateTimeUtcFromString,
});
export type Run = typeof Run.Type;

export const Submission = Schema.Struct({
  /** A retry with the same ID returns the same run. */
  requestId: Schema.String.check(Schema.isUUID()),

  /** A kind goes through the rules. A workflow name skips them. */
  target: Schema.Struct({
    by: Schema.Literals(["kind", "workflow"]),
    name: Schema.NonEmptyString,
  }),
  input: Schema.Json,

  /** Start a new run although the last run for the same work succeeded. */
  again: Schema.Boolean,
});
export type Submission = typeof Submission.Type;

export class Unauthorized extends Schema.TaggedError<
  Unauthorized,
  { readonly brand: unique symbol }
>()("Unauthorized", {}, { httpApiStatus: 401 }) {}

export class NoRuleForKind extends Schema.TaggedError<
  NoRuleForKind,
  { readonly brand: unique symbol }
>()("NoRuleForKind", { kind: Schema.String }, { httpApiStatus: 422 }) {}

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

export class RunNotFound extends Schema.TaggedError<
  RunNotFound,
  { readonly brand: unique symbol }
>()("RunNotFound", { id: RunId }, { httpApiStatus: 404 }) {}

export class Authorization extends HttpApiMiddleware.Service<Authorization>()(
  "segno/Authorization",
  {
    requiredForClient: true,
    security: { bearer: HttpApiSecurity.bearer },
    error: Unauthorized,
  },
) {}

export class Api extends HttpApi.make("segno").add(
  HttpApiGroup.make("runs")
    .add(
      HttpApiEndpoint.post("submit", "/", {
        payload: Submission,
        success: Schema.Struct({ run: Run, created: Schema.Boolean }),
        error: [NoRuleForKind, UnknownWorkflow, InvalidInput],
      }),
      HttpApiEndpoint.get("list", "/", { success: Schema.Array(Run) }),
      HttpApiEndpoint.get("get", "/:id", {
        params: { id: RunId },
        success: Run,
        error: RunNotFound,
      }),
    )
    .middleware(Authorization)
    .prefix("/runs"),
) {}
