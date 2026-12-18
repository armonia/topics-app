/**
 * APPLYING A DIGEST REPLY, one answer at a time.
 *
 * A card answer goes through `postCardComment`, which in production is the
 * board's own comment route (the one the quick-reply button posts to): the
 * card wakes, moves or lands exactly as with a click. Only cards are answered
 * from here; a chat, a registry entry or a failing automation is named back as
 * something to open in the app. An item whose signature changed since the
 * digest was sent is refused: the person answered a question that is gone.
 */
import { optionLabel, type DigestItem } from "./items";
import { parseReply, type DigestAnswer } from "./reply";
import type { DigestState } from "./state";

export interface CardCommentResult { ok: boolean; status: number; delivery?: string; error?: string }

export interface ApplyDeps {
  /** The items as they are now. */
  current: () => DigestItem[];
  postCardComment: (projectId: string, taskId: string, body: { content: string; answerTo?: string }) => Promise<CardCommentResult>;
}

export interface AppliedAnswer {
  n: string;
  title: string;
  action: "answered" | "commented" | "shown";
  /** What was posted on the card, or the detail shown. */
  content: string;
  delivery?: string;
}

/** `understood` false = the text is not a digest reply at all (no digest sent, or no closed form): a bridge lets it go on as a normal message. */
export interface ApplyResult { ok: boolean; understood: boolean; applied: AppliedAnswer[]; errors: string[] }

function contentOf(answer: Exclude<DigestAnswer, { kind: "show" }>): string {
  if (answer.kind === "option") return answer.option;
  if (answer.kind === "no") return answer.reason ? `no: ${answer.reason}` : "no";
  return answer.text;
}

function detailOf(item: DigestItem): string {
  const lines = [item.title];
  if (item.question && item.question !== item.title) lines.push(item.question);
  item.options.forEach((o, i) => lines.push(`${i + 1}) ${optionLabel(o)}`));
  return lines.join("\n");
}

export async function applyReply(text: string, state: DigestState | null, deps: ApplyDeps): Promise<ApplyResult> {
  if (!state) return { ok: false, understood: false, applied: [], errors: ["No digest has been sent yet."] };
  const parsed = parseReply(text, state.map);
  if (!parsed.ok) return { ok: false, understood: false, applied: [], errors: [parsed.reason] };
  const now = new Map(deps.current().map((i) => [i.key, i]));
  const applied: AppliedAnswer[] = [];
  const errors: string[] = [];
  for (const answer of parsed.answers) {
    const sent = state.map.find((e) => e.n === answer.n)!;
    const item = now.get(sent.key);
    if (!item) { errors.push(`${answer.n} (${sent.title}) no longer waits for you.`); continue; }
    if (item.signature !== sent.signature) { errors.push(`${answer.n} changed since the digest: open it in the app.`); continue; }
    if (answer.kind === "show") { applied.push({ n: answer.n, title: item.title, action: "shown", content: detailOf(item) }); continue; }
    if (item.source !== "card" || !item.taskId || !item.projectId) {
      errors.push(`${answer.n} (${item.title}) is not answerable from the digest: open it in the app.`);
      continue;
    }
    const content = contentOf(answer);
    const asks = item.options.length > 0 && !!item.askId;
    try {
      const result = await deps.postCardComment(item.projectId, item.taskId, asks ? { content, answerTo: item.askId! } : { content });
      if (!result.ok) { errors.push(`${answer.n}: the card refused the answer (${result.error ?? result.status}).`); continue; }
      applied.push({ n: answer.n, title: item.title, action: asks ? "answered" : "commented", content, delivery: result.delivery });
    } catch (error) {
      errors.push(`${answer.n}: ${(error as Error)?.message ?? String(error)}`);
    }
  }
  // A bare «ok» that applied nothing is an «ok» said to someone else (a second one, or one after the items moved on), not a reply.
  const named = /\d{1,2}\.[1-9]/.test(text);
  return { ok: errors.length === 0, understood: applied.length > 0 || named, applied, errors };
}
