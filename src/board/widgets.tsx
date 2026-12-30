import { For, Show } from "solid-js";
import type { Run, Widget, WidgetCell } from "../api.ts";
import { formatCents, formatCount, formatDateTime } from "./format.ts";
import type { ListedRun } from "./run-tree.ts";

type ShownWidget = typeof Widget.Encoded;
type WidgetOf<Tag extends ShownWidget["_tag"]> = Extract<
  ShownWidget,
  { readonly _tag: Tag }
>;
type ShownCell = typeof WidgetCell.Encoded;

const Counts = (props: { readonly widget: WidgetOf<"Counts"> }) => (
  <dl class="facts">
    <For each={props.widget.items} keyed={({ label }) => label}>
      {(item) => (
        <div>
          <dt>{item().label}</dt>
          <dd class={{ warn: item().needsAttention && item().value > 0 }}>
            {formatCount(item().value)}
          </dd>
        </div>
      )}
    </For>
  </dl>
);

function Progress(props: { readonly widget: WidgetOf<"Progress"> }) {
  const format = (value: number) =>
    props.widget.unit === "dollars" ? formatCents(value) : formatCount(value);
  const percent = () =>
    Math.min(100, Math.max(0, (100 * props.widget.value) / props.widget.limit));

  return (
    <dl class="facts">
      <div>
        <dt>{props.widget.label}</dt>
        <dd>
          {format(props.widget.value)}{" "}
          <span class="muted">of {format(props.widget.limit)}</span>
        </dd>
        <div class="bar">
          <i style={{ width: `${percent()}%` }} />
        </div>
      </div>
    </dl>
  );
}

const isNumber = (cell: ShownCell) =>
  cell._tag === "Number" || cell._tag === "Dollars" || cell._tag === "Time";

function textOf(cell: ShownCell) {
  switch (cell._tag) {
    case "Text":
      return cell.text;

    case "Number":
      return formatCount(cell.value);

    case "Dollars":
      return formatCents(cell.amount);

    case "Time":
      return formatDateTime(Date.parse(cell.at));

    case "Run":
      return cell.name;
  }
}

function Table(props: {
  readonly widget: WidgetOf<"Table">;
  readonly children: ReadonlyArray<ListedRun>;
}) {
  const childOf = (cell: ShownCell) =>
    cell._tag === "Run"
      ? props.children.find(({ name }) => name === cell.name)
      : undefined;
  const isNumberColumn = (column: number) =>
    props.widget.rows.length > 0 &&
    props.widget.rows.every((row) => {
      const cell = row[column];
      return cell !== undefined && isNumber(cell);
    });

  return (
    <Show when={props.widget.rows.length > 0} fallback={<p class="muted">—</p>}>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <For each={props.widget.columns}>
                {(column, index) => (
                  <th scope="col" class={{ number: isNumberColumn(index()) }}>
                    {column}
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={props.widget.rows} keyed={(row) => JSON.stringify(row)}>
              {(row) => (
                <tr>
                  <For each={row()} keyed={false}>
                    {(cell) => (
                      <td class={{ number: isNumber(cell()) }}>
                        <Show when={childOf(cell())} fallback={textOf(cell())}>
                          {(child) => (
                            <a href={`#/runs/${child().id}`}>
                              {textOf(cell())}
                            </a>
                          )}
                        </Show>
                      </td>
                    )}
                  </For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <Show when={props.widget.hiddenRows > 0}>
        <p class="muted">{formatCount(props.widget.hiddenRows)} more</p>
      </Show>
    </Show>
  );
}

export function Widgets(props: {
  readonly run: typeof Run.Encoded;
  readonly runs: ReadonlyArray<ListedRun>;
}) {
  const children = () =>
    props.runs.filter(({ parentId }) => parentId === props.run.id);

  return (
    <Show when={props.run.widgets.length > 0}>
      <div class="widgets">
        <For each={props.run.widgets} keyed={({ name }) => name}>
          {(shown) => {
            const widget = () => shown().widget;
            const as = <Tag extends ShownWidget["_tag"]>(tag: Tag) => {
              const current = widget();
              return current._tag === tag
                ? (current as WidgetOf<Tag>)
                : undefined;
            };

            return (
              <section
                class={["card", "widget", { wide: widget()._tag === "Table" }]}
                aria-label={shown().name}
              >
                <h2>{shown().name}</h2>
                <Show when={as("Counts")}>
                  {(counts) => <Counts widget={counts()} />}
                </Show>
                <Show when={as("Progress")}>
                  {(progress) => <Progress widget={progress()} />}
                </Show>
                <Show when={as("Table")}>
                  {(table) => <Table widget={table()} children={children()} />}
                </Show>
              </section>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
