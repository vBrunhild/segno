/** Puts each run below the run that started it, and groups them by day. */
import type { RunSummary } from "../api.ts";

export type ListedRun = typeof RunSummary.Encoded;

export interface RunNode {
  readonly run: ListedRun;

  /** Newest first. */
  readonly children: ReadonlyArray<RunNode>;
}

export interface RunGroup {
  readonly title: string;
  readonly nodes: ReadonlyArray<RunNode>;
}

const ACTIVE = "Active";

const DAY = 86_400_000;

const dayFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

export const isSameDay = (time: string, now: number) =>
  new Date(time).toDateString() === new Date(now).toDateString();

function dayOf(time: string, now: number) {
  if (isSameDay(time, now)) return "Today";
  if (isSameDay(time, now - DAY)) return "Yesterday";

  return dayFormat.format(new Date(time));
}

const isActive = ({ run, children }: RunNode): boolean =>
  run.endedAt === null || children.some((child) => isActive(child));

export function groupRuns(
  runs: ReadonlyArray<ListedRun>,
  now: number,
): ReadonlyArray<RunGroup> {
  const ids = new Set(runs.map(({ id }) => id));
  const newestFirst = runs.toSorted((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const byParent = Map.groupBy(newestFirst, ({ parentId }) =>
    parentId !== null && ids.has(parentId) ? parentId : null,
  );

  const nodesBelow = (parentId: string | null): ReadonlyArray<RunNode> =>
    (byParent.get(parentId as ListedRun["parentId"]) ?? []).map((run) => ({
      run,
      children: nodesBelow(run.id),
    }));

  const byTitle = Map.groupBy(nodesBelow(null), (node) =>
    isActive(node) ? ACTIVE : dayOf(node.run.createdAt, now),
  );
  const active = byTitle.get(ACTIVE);
  byTitle.delete(ACTIVE);

  return [
    ...(active === undefined ? [] : [{ title: ACTIVE, nodes: active }]),
    ...[...byTitle].map(([title, nodes]) => ({ title, nodes })),
  ];
}
