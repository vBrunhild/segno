/** Text always enters the page through these functions, so it never becomes HTML. */

export function element<Name extends keyof HTMLElementTagNameMap>(
  name: Name,
  ...children: ReadonlyArray<Node | string>
): HTMLElementTagNameMap[Name] {
  const created = document.createElement(name);
  created.append(...children);

  return created;
}

export function link(href: string, text: string) {
  const created = element("a", text);
  created.href = href;

  return created;
}

/** Writing the same text again would remove a text selection. */
export function setText(target: Element, text: string) {
  if (target.textContent !== text) target.textContent = text;
}

export interface Row<Item> {
  readonly element: HTMLElement;
  readonly update: (item: Item) => void;
}

/** Shows one element for each item. An item keeps its element, so the focus and a text selection stay. */
export function keyedList<Item>(
  parent: HTMLElement,
  options: {
    readonly keyOf: (item: Item) => string;
    readonly makeRow: (item: Item) => Row<Item>;
  },
) {
  const rows = new Map<string, Row<Item>>();

  return (items: ReadonlyArray<Item>) => {
    const keys = new Set(items.map((item) => options.keyOf(item)));
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;

      row.element.remove();
      rows.delete(key);
    }

    let next = parent.firstElementChild;
    for (const item of items) {
      const key = options.keyOf(item);
      const known = rows.get(key);
      const row = known ?? options.makeRow(item);
      rows.set(key, row);
      row.update(item);

      if (next === row.element) {
        next = next.nextElementSibling;
        continue;
      }

      // `insertBefore` would remove the focus from an element that is already on the page.
      if (known === undefined) parent.insertBefore(row.element, next);
      else parent.moveBefore(row.element, next);
    }
  };
}
