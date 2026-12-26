// usage-fallback.ts - a turn that dies on a spent plan moves the chat to the
// next configured provider instead of retrying the one that cannot answer.
//
// Measured 2026-12-05: Codex turns hit "usage limit" and the chat kept
// resuming on the same provider every five minutes until the resume chain gave
// up. A spent plan, a spent usage window and a spent credit balance are not
// transient: the same request sent again gets the same answer. The chat is
// pinned to the next provider that can answer now, the resume sweep resends
// the unanswered message there (it reads `topic.provider`), and the chat says
// which provider took over.

import { BILLING_FAILED_RE, CREDIT_EXHAUSTED_RE } from "../../shared/credit-exhausted";
import { providerHoldKey } from "../../shared/provider-hold";
import { providerPreferenceRank } from "./index";

const USAGE_EXHAUSTED_RE = /usage limit|usage window exhausted/i;

/** Whether an error says the plan, its usage window or its credit is spent,
 *  or the account's billing failed (HTTP 402): none of them answers again soon. */
export function isUsageExhaustedError(message: string | null | undefined): boolean {
  if (typeof message !== "string" || message === "") return false;
  return USAGE_EXHAUSTED_RE.test(message) || CREDIT_EXHAUSTED_RE.test(message) || BILLING_FAILED_RE.test(message);
}

/** Whether an error is a billing failure (see `BILLING_FAILED_RE`). */
export function isBillingFailedError(message: string | null | undefined): boolean {
  return typeof message === "string" && BILLING_FAILED_RE.test(message);
}

export interface FallbackCandidate {
  name: string;
  connected: boolean;
  /** Can run a streamed chat turn. */
  streams: boolean;
}

/**
 * The provider that takes over, or null when none can answer now. Candidates
 * are the known runtimes in the registry's preference order; a provider on the
 * same plan as the spent one (they share one hold key) and a held one are
 * skipped, since both would fail the same way.
 */
export function pickFallbackProvider(
  current: string,
  candidates: readonly FallbackCandidate[],
  isHeld: (name: string) => boolean,
): string | null {
  const spentPlan = providerHoldKey(current);
  const knownCount = providerPreferenceRank("");
  const usable = candidates
    .filter((c) => c.name !== current && c.connected && c.streams)
    .filter((c) => providerPreferenceRank(c.name) < knownCount)
    .filter((c) => !(spentPlan && providerHoldKey(c.name) === spentPlan))
    .filter((c) => !isHeld(c.name))
    .sort((a, b) => providerPreferenceRank(a.name) - providerPreferenceRank(b.name));
  return usable[0]?.name ?? null;
}

export interface UsageFallbackInput {
  error: string;
  currentProvider: string;
  topic: { provider?: string | null; model?: string | null; tools?: readonly string[] | null };
  candidates: readonly FallbackCandidate[];
  isHeld: (name: string) => boolean;
}

/**
 * Pins the topic to the next provider when `error` is a spent plan. Returns
 * the provider's name (the caller saves the topic and tells the chat), or null
 * when the error is another kind or nobody can take over. A chat with a limited
 * list of tools never moves (CHAT-FORK-06): elsewhere it would have them all, so
 * it waits for the plan to come back.
 */
export function applyUsageFallback(input: UsageFallbackInput): string | null {
  if (!isUsageExhaustedError(input.error) || input.topic.tools) return null;
  const next = pickFallbackProvider(input.currentProvider, input.candidates, input.isHeld);
  if (!next) return null;
  input.topic.provider = next;
  // A model id belongs to its provider: the new one picks its own default.
  input.topic.model = null;
  return next;
}

/** The line the chat shows when the provider changes under the person. */
export function fallbackNotice(from: string, to: string): string {
  return `Il limite d'uso di ${from} è esaurito: questa chat passa a ${to} e il messaggio viene rimandato lì.`; // allow-italian: chat text
}

/** The notice at the tail of a finalized error text, or "" when there is none. */
export function trailingFallbackNotice(text: string): string {
  const m = /\n\nIl limite d'uso di .+ questa chat passa a .+$/s.exec(text); // allow-italian: chat text
  return m ? m[0].slice(2) : "";
}
