/** Big cards of the Plan: the `big_card` tool reads, creates and edits them on the session's board. */
import { httpJson } from "../../scripts/lib/topics-http";
import type { ParsedArgs } from "../../scripts/lib/topics-http";

export const BIG_CARD_TOOLS = [
  {
    name: "big_card",
    description:
      "BIG CARDS of your project's Plan: one result worked on by several areas (the milestones with the same title, one branch per area), whose progress and expected end Topics computes by itself. With no `branches` and no `new_title` it READS: all big cards, or the one named by `title`. Otherwise it creates or edits the card `title`: a branch you name gets exactly the `cards` you give (omit `cards` to leave them), a branch you do not name is left alone. `remove` drops a branch and DELETES its Plan milestones, with the texts and sources written on them; its cards stay. Cards are only linked and unlinked, never created, deleted or moved on the board: make them first with create_task.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The big card's name. Required to create or edit; matching ignores case." },
        new_title: { type: "string", description: "Rename it (every branch at once)." },
        branches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              area: { type: ["string", "null"], description: "Area name (created if new). null = the branch of cards with no area." },
              cards: { type: "array", items: { type: "string" }, description: "Task ids (8-character short ids work): the FULL set of this branch." },
              remove: { type: "boolean", description: "Drop this branch and delete its milestones with their texts and sources (not undoable); its cards stay on the board." },
            },
            required: ["area"],
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const;

interface BigCardView {
  title: string;
  branches: { area: string | null; cards: { id: string; text: string; status: string }[] }[];
}

const lines = (card: BigCardView): string => [
  `Big card «${card.title}»`,
  ...card.branches.flatMap((b) => [
    `  ${b.area ?? "(no area)"}: ${b.cards.filter((c) => c.status === "done").length}/${b.cards.length} done`,
    ...b.cards.map((c) => `    - ${c.id.slice(0, 8)} [${c.status}] ${c.text}`),
  ]),
].join("\n");

export async function callBigCard(
  args: ParsedArgs,
  toolArgs: { title?: unknown; new_title?: unknown; branches?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const base = `/api/sessions/${encodeURIComponent(args.sessionKey)}/big-cards`;
  const title = typeof toolArgs.title === "string" ? toolArgs.title.trim() : "";
  if (toolArgs.branches === undefined && !toolArgs.new_title) {
    const path = title ? `${base}?title=${encodeURIComponent(title)}` : base;
    const bigCards = (await httpJson<{ bigCards: BigCardView[] }>(args, "GET", path, undefined, fetchImpl))?.bigCards ?? [];
    return bigCards.length ? bigCards.map(lines).join("\n\n") : "No big card found on this board.";
  }
  if (!title) throw new Error("big_card: 'title' (string) is required to create or edit");
  const body = { title, newTitle: toolArgs.new_title, branches: toolArgs.branches };
  const bigCard = (await httpJson<{ bigCard: BigCardView | null }>(args, "PUT", base, body, fetchImpl))?.bigCard;
  return bigCard ? lines(bigCard) : `Big card «${title}» has no branches left.`;
}
