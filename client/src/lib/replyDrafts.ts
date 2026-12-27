/**
 * The half-written reply to a card: kept on the server ONLY, in one map, so it
 * is the same text in the card, in its drawer and on another device. No browser
 * copy: a reply sent from the phone must not come back on the computer.
 *
 * What is typed here stays in front of the server's map until a write of it is
 * confirmed, and is retried until then. Nothing is written before a read
 * succeeded: the map holds the replies of every card. Reads and writes run one
 * at a time, so a late answer never undoes a newer one.
 */
import { onDraftFlush, uiPut, uiRead } from './boardDraftsIO';

const KEY = 'board-task-drafts';
const CAP = 50;
const TYPING_MS = 800;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30_000;

let cache: Record<string, string> = {};
let loaded = false;
/** Edits not confirmed by the server yet; `''` is a reply removed. */
const unsent = new Map<string, string>();
let chain: Promise<unknown> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let retryIn = RETRY_MIN_MS;
const listeners = new Set<() => void>();
const notify = (): void => { for (const l of listeners) l(); };

function enqueue(job: () => Promise<void>): Promise<void> {
  const run = chain.then(job);
  chain = run.catch(() => {});
  return run;
}

function withUnsent(base: Record<string, string>): Record<string, string> {
  const next = { ...base };
  for (const [taskId, text] of unsent) {
    if (text) next[taskId] = text;
    else delete next[taskId];
  }
  // Bounded map: drop the oldest entries past the cap (insertion order).
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - CAP; i++) delete next[keys[i]];
  return next;
}

async function read(): Promise<boolean> {
  const server = await uiRead<Record<string, string>>(KEY);
  if (!server.ok) return false;
  loaded = true;
  cache = withUnsent(server.value ?? {});
  notify();
  return true;
}

function schedule(ms: number): void {
  clearTimeout(timer);
  timer = setTimeout(() => { timer = undefined; void enqueue(write); }, ms);
}

function retry(): void {
  schedule(retryIn);
  retryIn = Math.min(retryIn * 2, RETRY_MAX_MS);
}

function confirm(sent: ReadonlyMap<string, string>): void {
  for (const [taskId, text] of sent) if (unsent.get(taskId) === text) unsent.delete(taskId);
  retryIn = RETRY_MIN_MS;
}

/** Read just before writing: the other devices' replies are not ours to undo. */
async function write(keepalive = false): Promise<void> {
  if (!unsent.size) return;
  if (!(await read())) return retry();
  const sent = new Map(unsent);
  if (!(await uiPut(KEY, cache, keepalive))) return retry();
  confirm(sent);
}

/**
 * A window only hidden has time to read first. A page that is going has not: it
 * sends what it last read, and never without one read.
 */
function flush(leaving: boolean): void {
  if (!unsent.size) return;
  clearTimeout(timer);
  timer = undefined;
  if (!leaving) { void enqueue(() => write(true)); return; }
  if (!loaded) return;
  const sent = new Map(unsent);
  void uiPut(KEY, cache, true).then((ok) => (ok ? confirm(sent) : retry()));
}
onDraftFlush(flush);

/** Read the map again: the server wins, except over what is not confirmed yet. */
export function refreshReplyDrafts(): Promise<void> {
  return enqueue(async () => {
    if ((await read()) && unsent.size && timer === undefined) schedule(TYPING_MS);
  });
}

export const peekReplyDraft = (taskId: string): string => cache[taskId] ?? '';

export function setReplyDraft(taskId: string, text: string): void {
  if (loaded && peekReplyDraft(taskId) === text) return;
  unsent.set(taskId, text);
  if (text) cache[taskId] = text;
  else delete cache[taskId];
  schedule(text ? TYPING_MS : 0);
  notify();
}

// Back in front: another device may have sent the reply meanwhile.
const onReturn = (): void => {
  if (document.visibilityState !== 'hidden') void refreshReplyDrafts();
};

export function subscribeReplyDrafts(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== 'undefined') {
    window.addEventListener?.('focus', onReturn);
  }
  listeners.add(listener);
  if (!loaded) void refreshReplyDrafts();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener?.('focus', onReturn);
  };
}

/** @internal Tests only. */
export function __resetReplyDrafts(): void {
  clearTimeout(timer);
  timer = undefined;
  cache = {};
  loaded = false;
  unsent.clear();
  chain = Promise.resolve();
  retryIn = RETRY_MIN_MS;
  listeners.clear();
}
