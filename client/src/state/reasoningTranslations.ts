import { useSyncExternalStore } from 'react';
import { apiFetch } from '../lib/shell/net';
import { isTranslatableSentence, splitSentences } from '../../../shared/reasoning-sentences';

/**
 * The reasoning sentences the server translated into the chat language.
 *
 * A translation is stored under the exact (trimmed) text of the sentence it
 * replaces, so a row finds it by cutting its own text with the same function the
 * server cut it with (`shared/reasoning-sentences.ts`) and looking each piece up.
 * That makes the two sources interchangeable: the WebSocket frames that arrive
 * while the model writes, and the answer of `POST /api/reasoning/translate` for
 * a settled block, both end up here and a row cannot tell them apart.
 *
 * A row with no entry shows its original text, which is also what happens when
 * the server has nothing to translate with.
 */

/** Old sentences leave first: a long session must not grow this without bound. */
const MAX_ENTRIES = 4000;
/** After "not available" the server is not asked again for this long. */
const UNAVAILABLE_BACKOFF_MS = 5 * 60_000;

const entries = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;
let unavailableUntil = 0;
/** Blocks already sent to the server, so a re-render never asks twice. */
const asked = new Set<string>();
const noop = (): void => {};
/** Blocks waiting for the helper, oldest first: the next one leaves from the end. */
const waiting: string[] = [];
/** How many rows still want each waiting block: one row going away must not drop another's ask. */
const waiters = new Map<string, number>();
let inFlight = false;
/** Bumped by the reset, so an ask from before it does not start the queue of the next test. */
let generation = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const getVersion = () => version;

/** Stores one translated sentence. The same pair twice changes nothing and does not notify. */
export function rememberReasoningTranslation(source: string, text: string): void {
  const key = source.trim();
  if (!key || entries.get(key) === text) return;
  entries.delete(key);
  entries.set(key, text);
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  version++;
  for (const listener of listeners) listener();
}

/** Re-renders the component whenever a translation lands. */
export function useReasoningTranslationsVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

/** The messages whose reasoning is shown as the model wrote it. */
const originals = new Set<string>();

export function toggleReasoningOriginal(messageId: string): void {
  if (!originals.delete(messageId)) originals.add(messageId);
  version++;
  for (const listener of listeners) listener();
}

export function useShowReasoningOriginal(messageId: string | undefined): boolean {
  const read = () => !!messageId && originals.has(messageId);
  return useSyncExternalStore(subscribe, read, read);
}

interface AppliedTranslation {
  /** The text with every translated sentence swapped in; the original where there is none. */
  text: string;
  /** How many sentences were swapped. Zero means `text` is the original. */
  count: number;
}

/** Swaps the translated sentences into `content`, keeping the whitespace around each one. */
export function applyReasoningTranslations(content: string): AppliedTranslation {
  // The common case, nothing translated yet: no need to cut the text at all.
  if (entries.size === 0) return { text: content, count: 0 };
  let count = 0;
  let text = '';
  for (const part of splitSentences(content)) {
    const core = part.trim();
    const translated = core ? entries.get(core) : undefined;
    if (translated === undefined) {
      text += part;
      continue;
    }
    count++;
    const start = part.indexOf(core);
    text += part.slice(0, start) + translated + part.slice(start + core.length);
  }
  return { text, count };
}

/**
 * Asks the server for the translation of a settled block, once per block, when
 * a person can see it: `ReasoningRow` calls this only while its body is open
 * AND on screen. The sentences that stream live arrive by themselves.
 *
 * At most ONE ask is in flight. The server translates through a single local
 * helper, so a second ask in parallel finishes no sooner: it only holds one of
 * the few HTTP connections the webview opens to the server. Six of them held
 * for minutes (2-50 s each, one leaving and the next starting 1 ms later) once
 * made a new chat wait ~8 s for its first request.
 *
 * The rest wait, and the NEWEST ask leaves first: a row asks when it comes on
 * screen, so the last one to ask is the block the person is looking at now,
 * while the older ones were scrolled past. The function returned withdraws the
 * ask (the row was closed, scrolled away or unmounted): a block still waiting
 * leaves the queue, one already sent is let finish.
 */
export function requestReasoningTranslation(content: string): () => void {
  if (!content.trim() || asked.has(content) || Date.now() < unavailableUntil) return noop;
  if (!splitSentences(content).some(isTranslatableSentence)) return noop;
  waiters.set(content, (waiters.get(content) ?? 0) + 1);
  // Asked again (another row with the same text): it becomes the newest.
  const at = waiting.indexOf(content);
  if (at !== -1) waiting.splice(at, 1);
  waiting.push(content);
  pump();
  let withdrawn = false;
  return () => {
    if (withdrawn) return;
    withdrawn = true;
    const left = (waiters.get(content) ?? 0) - 1;
    if (left > 0) {
      waiters.set(content, left);
      return;
    }
    if (!waiters.delete(content)) return;
    const i = waiting.indexOf(content);
    if (i !== -1) waiting.splice(i, 1);
  };
}

function pump(): void {
  if (inFlight) return;
  if (Date.now() < unavailableUntil) {
    // Nothing to translate with: the rows ask again when they next come on screen.
    waiting.length = 0;
    waiters.clear();
    return;
  }
  const content = waiting.pop();
  if (content === undefined) return;
  waiters.delete(content);
  asked.add(content);
  inFlight = true;
  const gen = generation;
  void translateBlock(content).finally(() => {
    if (gen !== generation) return;
    inFlight = false;
    pump();
  });
}

async function translateBlock(content: string): Promise<void> {
  try {
    const res = await apiFetch('/api/reasoning/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: content }),
    });
    if (!res.ok) {
      // A failed ask may be tried again the next time the row comes on screen.
      asked.delete(content);
      return;
    }
    const data = (await res.json()) as { available?: boolean; sentences?: Array<{ source: string; text: string }> };
    if (data.available === false) {
      unavailableUntil = Date.now() + UNAVAILABLE_BACKOFF_MS;
      asked.delete(content);
      return;
    }
    for (const s of data.sentences ?? []) rememberReasoningTranslation(s.source, s.text);
  } catch {
    asked.delete(content);
  }
}

/** @internal Test seam: back to an empty store. */
export function resetReasoningTranslations(): void {
  originals.clear();
  entries.clear();
  asked.clear();
  waiting.length = 0;
  waiters.clear();
  inFlight = false;
  generation++;
  unavailableUntil = 0;
  version++;
  for (const listener of listeners) listener();
}
