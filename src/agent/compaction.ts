/** The messages of a conversation. The agent can fold its finished turns into a summary. */
import { Result, Schema } from "effect";
import { Prompt, Tool } from "effect/ai";

const RECENT_TURNS = 3;
const SMALLEST_FOLD = 5_000;
const CHARACTERS_PER_TOKEN = 4;

const Range = Schema.Struct({
  first: Schema.Int,
  last: Schema.Int,
  summary: Schema.String,
});
type Range = typeof Range.Type;

const Compress = Schema.Struct({ ranges: Schema.Array(Range) });
const decodeCompress = Schema.decodeUnknownResult(Compress);

const Restore = Schema.Struct({ turn: Schema.Int });
const decodeRestore = Schema.decodeUnknownResult(Restore);

/** Segno answers these tools without a step, because a replay gives the same results. */
export const compactionTools = {
  compress: Tool.make("compress", {
    description: [
      "Replaces finished turns with your summary, so that the conversation gets shorter.",
      "Each tool result ends with the number of its turn, such as `[Turn 4]`.",
      "A range goes from its first turn to its last turn, and both are included.",
      "The requests of the workflow stay in full.",
      "The next request after a fold is more expensive, so prefer one large fold to many small ones.",
    ].join(" "),
    parameters: Compress,
  }),
  restore: Tool.make("restore", {
    description:
      "Returns the original text of one folded turn. The turn stays folded. You can call this tool several times.",
    parameters: Restore,
  }),
} as const;

interface FinishedTurn {
  /** Null if the token limit cut off the reply. The model then does not see it again. */
  readonly reply: {
    readonly messages: ReadonlyArray<Prompt.Message>;
    readonly outputTokens: number;
  } | null;
  readonly results: ReadonlyArray<Prompt.ToolResultPart>;
  /** What Segno tells the agent after the turn. */
  readonly note: string | null;
}

type Entry =
  | { readonly _tag: "Request"; readonly message: Prompt.Message }
  | {
      readonly _tag: "Turn";
      readonly number: number;
      readonly messages: ReadonlyArray<Prompt.Message>;
      readonly tokens: number;
    };

interface Fold {
  readonly first: number;
  readonly last: number;
  readonly summaryTurn: number;
}

const userMessage = (text: string) =>
  Prompt.userMessage({ content: [Prompt.textPart({ text })] });

const tokensOf = (text: string) => text.length / CHARACTERS_PER_TOKEN;

const tokensOfResult = ({ result }: Prompt.ToolResultPart) =>
  tokensOf(
    typeof result === "string" ? result : (JSON.stringify(result) ?? ""),
  );

const sum = (numbers: ReadonlyArray<number>) =>
  numbers.reduce((total, number) => total + number, 0);

const turnsOf = ({ first, last }: { first: number; last: number }) =>
  first === last ? `turn ${first}` : `turns ${first} to ${last}`;

/** What the agent said, called and read. Reasoning and the messages of Segno are left out. */
const partsForAgent = (message: Prompt.Message): ReadonlyArray<Schema.Json> => {
  if (message.role !== "assistant" && message.role !== "tool") return [];

  return message.content.flatMap((part): ReadonlyArray<Schema.Json> => {
    switch (part.type) {
      case "text":
        return [{ type: part.type, text: part.text }];
      case "tool-call":
        return [
          {
            type: part.type,
            name: part.name,
            params: part.params as Schema.Json,
          },
        ];
      case "tool-result":
        return [
          {
            type: part.type,
            name: part.name,
            isFailure: part.isFailure,
            result: part.result as Schema.Json,
          },
        ];
      default:
        return [];
    }
  });
};

const isInside = (turn: number, { first, last }: Fold | Range) =>
  first <= turn && turn <= last;

const overlaps = (a: Fold | Range, b: Fold | Range) =>
  a.first <= b.last && b.first <= a.last;

const contains = (outer: Fold | Range, inner: Fold | Range) =>
  outer.first <= inner.first && inner.last <= outer.last;

/**
 * Holds no state that must be saved: the same requests, replies and results give the same
 * messages after a replay.
 */
export const makeTranscript = (instructions: string) => {
  const entries: Array<Entry> = [];
  let sizes: ReadonlyArray<number> = [];
  let folds: ReadonlyArray<Fold> = [];

  const addRequest = (text: string) => {
    entries.push({ _tag: "Request", message: userMessage(text) });
  };

  const addTurn = ({ reply, results, note }: FinishedTurn) => {
    const number = sizes.length + 1;
    const labelled = Prompt.toolMessage({
      content: results,
      options: { segno: { turn: number } },
    });
    const tokens =
      (reply?.outputTokens ?? 0) +
      sum(results.map((result) => tokensOfResult(result))) +
      tokensOf(note ?? "");

    entries.push({
      _tag: "Turn",
      number,
      messages: [
        ...(reply?.messages ?? []),
        ...(results.length === 0 ? [] : [labelled]),
        ...(note === null ? [] : [userMessage(note)]),
      ],
      tokens,
    });
    sizes = [...sizes, tokens];
  };

  const messagesOf = (entry: Entry): ReadonlyArray<Prompt.Message> => {
    if (entry._tag === "Request") return [entry.message];

    const fold = folds.find((candidate) => isInside(entry.number, candidate));
    if (fold === undefined) return entry.messages;
    if (entry.number !== fold.first) return [];

    return [
      userMessage(
        `Segno folded ${turnsOf(fold)}. The summary is in the call of \`compress\` in turn ${fold.summaryTurn}.`,
      ),
    ];
  };

  const messages = (): ReadonlyArray<Prompt.Message> => [
    Prompt.systemMessage({ content: instructions }),
    ...entries.flatMap((entry) => messagesOf(entry)),
  ];

  const problemOf = (range: Range): string | undefined => {
    const { first, last, summary } = range;
    const turns = turnsOf(range);
    const lastFoldable = Math.max(sizes.length - RECENT_TURNS, 0);

    if (first > last) return `The first turn ${first} is after ${last}.`;
    if (first < 1 || last > lastFoldable)
      return `You cannot fold ${turns}. The last ${RECENT_TURNS} finished turns stay, so you can fold turns from 1 to ${lastFoldable}.`;

    const cut = folds.find(
      (fold) => overlaps(range, fold) && !contains(range, fold),
    );
    if (cut !== undefined)
      return `The range of ${turns} contains only a part of the earlier fold of ${turnsOf(cut)}. Include all of it or nothing.`;

    const tokens = sum(
      sizes.filter((_, index) => {
        const turn = index + 1;
        return (
          isInside(turn, range) && !folds.some((fold) => isInside(turn, fold))
        );
      }),
    );
    if (tokens < SMALLEST_FOLD)
      return `The range of ${turns} has about ${Math.floor(tokens)} tokens that are not folded yet. A range needs at least ${SMALLEST_FOLD}.`;
    if (summary.trim() === "") return `The summary of ${turns} is empty.`;
    if (tokensOf(summary) >= tokens)
      return `The summary of ${turns} has about ${Math.ceil(tokensOf(summary))} tokens. It must be shorter than the ${Math.floor(tokens)} tokens that it replaces.`;

    return undefined;
  };

  /** Folds all ranges or nothing. Call it before `addTurn` of the turn that has the call. */
  const compress = (params: unknown): Result.Result<string, string> => {
    const decoded = decodeCompress(params);
    if (Result.isFailure(decoded)) return Result.fail(decoded.failure.message);

    const { ranges } = decoded.success;
    if (ranges.length === 0) return Result.fail("The list of ranges is empty.");

    const problems = ranges.flatMap((range) => problemOf(range) ?? []);
    const overlapping = ranges.flatMap((range, index) =>
      ranges
        .slice(index + 1)
        .filter((other) => overlaps(range, other))
        .map(
          (other) =>
            `The ranges of ${turnsOf(range)} and ${turnsOf(other)} overlap.`,
        ),
    );
    const reasons = [...problems, ...overlapping];
    if (reasons.length > 0)
      return Result.fail(["Segno folded nothing.", ...reasons].join(" "));

    const summaryTurn = sizes.length + 1;
    folds = [
      ...folds.filter((fold) => !ranges.some((range) => contains(range, fold))),
      ...ranges.map(({ first, last }) => ({ first, last, summaryTurn })),
    ];

    return Result.succeed(
      `Segno folded ${ranges.map((range) => turnsOf(range)).join(", ")}.`,
    );
  };

  const restore = (params: unknown): Result.Result<Schema.Json, string> => {
    const decoded = decodeRestore(params);
    if (Result.isFailure(decoded)) return Result.fail(decoded.failure.message);

    const { turn } = decoded.success;
    const entry = entries.find(
      (candidate) => candidate._tag === "Turn" && candidate.number === turn,
    );
    const isFolded = folds.some((fold) => isInside(turn, fold));
    if (entry?._tag !== "Turn" || !isFolded)
      return Result.fail(`Turn ${turn} is not folded.`);

    return Result.succeed(
      entry.messages.flatMap((message) => partsForAgent(message)),
    );
  };

  return { addRequest, addTurn, messages, compress, restore };
};
