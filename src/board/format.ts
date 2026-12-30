import type { RunSummary } from "../api.ts";
import { SLOW } from "./waterfall.ts";

type ShownRun = typeof RunSummary.Encoded;

export const formatWorkflow = (run: ShownRun) =>
  run.isTrial ? `${run.workflow} (trial, not live)` : run.workflow;

const shortWorkflow = ({ workflow }: ShownRun) =>
  workflow.slice(workflow.indexOf("/") + 1);

export const titleOf = (run: ShownRun) =>
  `${run.name ?? shortWorkflow(run)}${run.isTrial ? " (trial)" : ""}`;

const exactDollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

const cents = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

export const formatDollars = (amount: number) => exactDollars.format(amount);

export const formatCents = (amount: number) =>
  amount > 0 && amount < 0.01 ? "< $0.01" : cents.format(amount);

export const formatCost = (run: {
  readonly cost: number;
  readonly isCostComplete: boolean;
}) => `${run.isCostComplete ? "" : "at least "}${formatDollars(run.cost)}`;

export function formatDuration(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) return `${hours} h ${minutes % 60} min`;
  if (minutes > 0) return `${minutes} min ${seconds % 60} s`;
  return `${seconds} s`;
}

/** Without an end, the duration grows. */
export const runDuration = (run: ShownRun, now: number) =>
  formatDuration(
    (run.endedAt === null ? now : Date.parse(run.endedAt)) -
      Date.parse(run.createdAt),
  );

/** Empty if the run uses only the keys with the name `default`. */
export const formatApiKeys = (run: ShownRun) =>
  Object.entries(run.apiKeys)
    .map(([provider, name]) => `${provider}/${name}`)
    .join(", ");

const clock = new Intl.DateTimeFormat("en-GB", { timeStyle: "short" });

const exactClock = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium" });

export const formatClock = (time: number) => clock.format(time);

export const formatExactClock = (time: number) => exactClock.format(time);

const dateTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

export const formatDateTime = (time: number) => dateTime.format(time);

const count = new Intl.NumberFormat("en-US");

export const formatCount = (value: number) => count.format(value);

export interface Wait {
  readonly text: string;

  /** The run that this run waits for. Null for other waits, and until the server starts that run. */
  readonly runId: string | null;
}

export function waitsOf(run: ShownRun): ReadonlyArray<Wait> {
  const others = [
    ...(isAtLimit(run) ? ["a higher cost limit"] : []),
    ...(run.wakesAt === null
      ? []
      : [`a timer until ${formatClock(Date.parse(run.wakesAt))}`]),
  ];

  return [
    ...run.pendingApprovals.map((approval) => ({
      text: `approval of ${approval}`,
      runId: null,
    })),
    ...run.awaitedRuns.map(({ name, id }) => ({ text: name, runId: id })),
    ...others.map((text) => ({ text, runId: null })),
  ];
}

const isAtLimit = (run: ShownRun) =>
  run.endedAt === null && run.cost >= run.costLimit;

export type Tone =
  | "working"
  | "waiting"
  | "attention"
  | "succeeded"
  | "failed"
  | "cancelled";

/** Attention: the run continues only if the owner does something. */
export function toneOf(run: ShownRun): Tone {
  if (statusOf(run) === "paused") return "waiting";

  if (
    run.endedAt === null &&
    (run.pendingApprovals.length > 0 || isAtLimit(run))
  )
    return "attention";

  switch (run.status) {
    case "queued":
    case "suspended":
      return "waiting";

    case "running":
      return "working";

    case "succeeded":
    case "failed":
    case "cancelled":
      return run.status;
  }
}

/** The status, or what a person asked the run to do. */
export function statusOf(run: ShownRun) {
  if (run.endedAt !== null) return run.status;
  if (run.endRequest === "stop") return "stopping";
  if (run.endRequest === "cancel") return "cancelling";
  if (run.isPaused) return run.status === "running" ? "pausing" : "paused";
  if (run.drain === "requested") return "draining";

  return run.status;
}

/** What a running run does now, from its last event. */
export function doingOf({ lastEvent }: ShownRun, now: number) {
  if (lastEvent === null) return { text: "starts", isSlow: false };

  const { createdAt, event } = lastEvent;
  const elapsed = now - Date.parse(createdAt);
  const withTime = (text: string) => `${text} ${formatDuration(elapsed)}`;

  switch (event._tag) {
    case "RequestStarted":
      return {
        text: withTime(`${event.agent} · thinks`),
        isSlow: elapsed >= SLOW,
      };

    case "ToolStarted":
      return {
        text: withTime(`${event.agent} · ${event.tool}`),
        isSlow: elapsed >= SLOW,
      };

    case "StepStarted":
      return { text: withTime(event.step), isSlow: false };

    default:
      return { text: "works", isSlow: false };
  }
}

export const formatJson = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);

/** JSON writes a text of many lines as one line, so such a text is shown as it is. */
export function formatResult(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return formatJson(value);

  const fields = Object.entries(value);
  const hasLines = fields.some(
    ([, field]) => typeof field === "string" && field.includes("\n"),
  );
  if (!hasLines) return formatJson(value);

  return fields
    .map(([name, field]) =>
      typeof field === "string" && field.includes("\n")
        ? `${name}:\n${field.trimEnd()}`
        : `${name}: ${formatJson(field)}`,
    )
    .join("\n");
}
