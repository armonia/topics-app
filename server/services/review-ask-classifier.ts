/**
 * Review question classifier: an agent that delivers with a question to a
 * person gets it sorted by a cheap model. A technical choice (which approach,
 * which order, translate by machine or by hand) is the agent's to take, so the
 * card goes back to it with "decide, with your recommendation" instead of
 * sitting in review as "waits for you". Only spend, anything public, real
 * people, logins, things to look at, irreversible or security questions stay
 * with a person. The question stays written in the thread either way.
 *
 * Fails toward the person: no model, no verdict, an unreadable answer, all keep
 * the card where it is.
 */
import { tryGetProvider } from "../providers";
import type { CompletionOptions } from "../providers/types";
import { CHEAP_MODEL } from "./backlog-triage";
import { askClassNeedsPerson, parseAskClass } from "../../shared/ask-class";

export type AskOwner = "agent" | "person";

/** First words of the note the agent receives; the sweep counts them to stop a loop. */
export const TECHNICAL_ASK_NOTE = "Decidi tu, con la consigliata"; // allow-italian: the agent-facing wording is the data

/** How many times a card is sent back for the same kind of question before a person gets it. */
/** Openings of the questions the server itself writes into `human_ask` (CI phase): they are notes, not an agent's technical choice. */
export const SERVER_ASK_PREFIXES = ["Fase CI ferma:", "Tre giri nella fase CI"] as const; // allow-italian: the wording is the data

export function isServerAsk(question: string): boolean {
  const q = question.trim();
  return SERVER_ASK_PREFIXES.some((p) => q.startsWith(p));
}

export const MAX_TECHNICAL_BOUNCES = 2;

export interface AskClassifierDeps {
  /** One model call on the cheap tier. Throws when no model answers. */
  ask?: (prompt: string) => Promise<string>;
}

export function buildClassifyPrompt(question: string): string {
  return [
    "An agent working a task board card left this question for a person. Decide who must answer it.",
    "Answer with ONE word on the first line: PERSON or AGENT.",
    "- PERSON only when it concerns: spending money, anything made public, real people's data or contacting real people (refund, an email to a customer or supplier), a login or credential, something the person must look at and judge (a logo, a design, a text's tone), anything irreversible, or security.",
    "- AGENT for every technical choice an engineer decides alone: approach, design, order of work, tooling, whether to translate with AI or by hand, whether a card is a duplicate, whether to run a test now or on another card.",
    "",
    "Question:",
    question.slice(0, 1500),
  ].join("\n");
}

/** The verdict of one answer; anything but a clear AGENT is the person's. */
export function parseOwner(answer: string): AskOwner {
  return /^\W*agent\b/i.test(answer.trim()) ? "agent" : "person";
}

export function makeClassifierAsk(getProvider: typeof tryGetProvider = tryGetProvider): (prompt: string) => Promise<string> {
  return async (prompt) => {
    const provider = getProvider();
    if (!provider?.connected) throw new Error("no model connected");
    const options: CompletionOptions = { timeoutMs: 60_000, isolated: true, purpose: "review-ask-classifier" };
    const cheap = CHEAP_MODEL[provider.name];
    if (cheap) options.model = cheap;
    const out = await provider.complete([{ role: "user", content: prompt }], options);
    return out.content ?? "";
  };
}

/** Who answers this question. A class the agent declared decides without a model call, except `system` and none. */
export async function classifyAsk(question: string, askClass: string | null | undefined, deps: AskClassifierDeps = {}): Promise<AskOwner> {
  const q = question.trim();
  if (!q) return "person";
  const cls = parseAskClass(askClass);
  const byClass = cls ? askClassNeedsPerson(cls) : null;
  if (byClass !== null) return byClass ? "person" : "agent";
  try {
    return parseOwner(await (deps.ask ?? makeClassifierAsk())(buildClassifyPrompt(q)));
  } catch { return "person"; }
}

/** The note that sends a technical question back to the agent that asked it. */
export function technicalAskNote(question: string): string {
  return `${TECHNICAL_ASK_NOTE}: la tua domanda è una scelta tecnica, non serve una persona. Scegli l'opzione che consigli, applicala, scrivi nel thread cosa hai deciso e perché, poi rimetti in review senza domande. La domanda era: ${question.trim().slice(0, 400)}`; // allow-italian: the agent-facing wording is the data
}

/** The question a review card waits on: its own field, else the block of the agent's last word. */
export function openQuestionOf(humanAsk: string | null | undefined, lastAgentComment: string | null | undefined): string {
  const field = (humanAsk ?? "").trim();
  if (field) return field;
  const block = /```question\b\s*([\s\S]*?)```/.exec(lastAgentComment ?? "")?.[1]?.trim();
  return block ?? "";
}
