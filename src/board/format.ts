import type { RunSummary } from "../api.ts";

export const formatWorkflow = (run: typeof RunSummary.Encoded) =>
  run.isTrial ? `${run.workflow} (trial, not live)` : run.workflow;

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

export const formatDollars = (amount: number) => dollars.format(amount);

export const formatCost = (run: {
  readonly cost: number;
  readonly isCostComplete: boolean;
}) => `${run.isCostComplete ? "" : "at least "}${formatDollars(run.cost)}`;

/** Without an end, the duration grows with the clock of the browser. */
export function formatDuration(start: string, end: string | null) {
  const endedAt = end === null ? Date.now() : Date.parse(end);
  const milliseconds = Math.max(0, endedAt - Date.parse(start));
  const seconds = Math.floor(milliseconds / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) return `${hours} h ${minutes % 60} min`;
  if (minutes > 0) return `${minutes} min ${seconds % 60} s`;
  if (seconds >= 10) return `${seconds} s`;
  return `${(Math.floor(milliseconds / 100) / 10).toFixed(1)} s`;
}

/** Empty if the run uses only the keys with the name `default`. */
export const formatApiKeys = (run: typeof RunSummary.Encoded) =>
  Object.entries(run.apiKeys)
    .map(([provider, name]) => `${provider}/${name}`)
    .join(", ");

export interface Wait {
  readonly text: string;

  /** The run that this run waits for. Null for other waits, and until the server starts that run. */
  readonly runId: string | null;
}

export function waitsOf(run: typeof RunSummary.Encoded): ReadonlyArray<Wait> {
  const isAtLimit = run.endedAt === null && run.cost >= run.costLimit;
  const others = [
    ...(isAtLimit ? ["A higher cost limit"] : []),
    ...(run.wakesAt === null ? [] : [`Timer: ${formatTime(run.wakesAt)}`]),
  ];

  return [
    ...run.pendingApprovals.map((approval) => ({
      text: `Approval: ${approval}`,
      runId: null,
    })),
    ...run.awaitedRuns.map(({ name, id }) => ({
      text: `Run: ${name}`,
      runId: id,
    })),
    ...others.map((text) => ({ text, runId: null })),
  ];
}

export const formatJson = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);

export const formatTime = (time: string) => new Date(time).toLocaleString();
