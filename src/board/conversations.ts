import type { Conversation, ConversationPart } from "../api.ts";
import { element, keyedList, type Row } from "./dom.ts";
import { formatJson } from "./format.ts";
import type { PageContext } from "./main.ts";
import type { Ask } from "./timeline.ts";

const paragraph = (text: string) => {
  const created = element("p", text);
  created.className = "lines";

  return created;
};

function partElements(part: ConversationPart): ReadonlyArray<HTMLElement> {
  switch (part._tag) {
    case "Text":
      return [paragraph(part.text)];

    case "Reasoning":
      return [element("h5", "Reasoning"), paragraph(part.text)];

    case "ToolCall": {
      const { tool, params, result } = part;
      const call = [
        element("h5", `Call of ${tool}`),
        element("pre", formatJson(params)),
      ];
      if (result === null) return [...call, paragraph("No saved result")];

      const title = element("h5", result.isFailure ? "Failure" : "Result");
      title.classList.toggle("problem", result.isFailure);
      return [...call, title, element("pre", formatJson(result.value))];
    }

    case "Other":
      return [element("h5", "Other"), element("pre", formatJson(part.value))];
  }
}

const conversationElements = ({ prompt, turns }: Conversation) => [
  element("h4", "Prompt"),
  paragraph(prompt ?? "The prompt was not saved"),
  ...turns.flatMap(({ turn, parts }) => [
    element("h4", `Turn ${turn}`),
    ...parts.flatMap((part) => partElements(part)),
  ]),
];

/** Loads the conversation each time the owner opens it. */
function makeConversationRow(
  { agent, ask }: Ask,
  load: (query: URLSearchParams) => ReturnType<typeof loadFrom>,
): Row<Ask> {
  const content = element("div");
  const details = element(
    "details",
    element("summary", `${agent} / ${ask}`),
    content,
  );

  details.addEventListener("toggle", async () => {
    if (!details.open) return;

    const answer = await load(new URLSearchParams({ agent, ask }));
    if (answer._tag === "Success")
      content.replaceChildren(...conversationElements(answer.body));
    else
      content.replaceChildren(
        paragraph("The conversation did not load. Close and open it again."),
      );
  });

  return { element: details, update: () => {} };
}

const loadFrom = (
  context: PageContext,
  runId: string,
  query: URLSearchParams,
) => context.ask<Conversation>(`/runs/${runId}/conversation?${query}`);

/** Hidden while no agent has a conversation. */
export function makeConversations(context: PageContext, runId: string) {
  const list = element("div");
  const updateList = keyedList<Ask>(list, {
    keyOf: ({ agent, ask }) => JSON.stringify([agent, ask]),
    makeRow: (item) =>
      makeConversationRow(item, (query) => loadFrom(context, runId, query)),
  });
  const section = element("section", element("h2", "Conversations"), list);

  return {
    element: section,
    update: (asks: ReadonlyArray<Ask>) => {
      section.hidden = asks.length === 0;
      updateList(asks);
    },
  };
}
