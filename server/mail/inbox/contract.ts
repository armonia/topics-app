/**
 * THE ADAPTER CONTRACT (rule P1): one command, JSON on stdin, JSON on stdout.
 *
 *   {"op":"list","cursor":<text|null>,"sinceMs":<epoch ms>,"limit":<n>}
 *     -> {"messages":[Message...],"cursor":<text|null>,"more":<bool>,"expired":<bool>}
 *   {"op":"read","id":"..."}  -> {"body":"..."}
 *   {"op":"draft","key":"...","replyTo":"<message id>"} -> {"id":"..."}   (optional; the key never repeats a draft)
 *   {"op":"watch"}  -> a long running process: one {"changed":true} line per change (optional; a doorbell, the cursor stays the truth)
 *
 *   {"op":"watch"} -> a process that stays up and writes one line `{"changed":true}` each time the mailbox changes (optional).
 *     A bell only brings the next read forward: the cursor stays the truth, and the 60 s round stays as the net.
 *
 * `expired: true` means the cursor is no longer known to the provider: the core
 * asks again with no cursor and a window start (`sinceMs`), never "from now".
 * `list` feeds the receiving round; `read` is the one call of `read_mail` (mail/read); `draft` is called by the rules (P9) and never sends anything.
 */
import { createSpawnAdapter, type AdapterResult, type AdapterRunner } from "../../schedule/deliver/adapter";
import { withoutGatewayToken } from "../../lib/child-env";
import type { Mailbox } from "./mailboxes";

export const LIST_TIMEOUT_MS = 30_000;
export const LIST_LIMIT = 100;
const SUBJECT_MAX = 300;
const SNIPPET_MAX = 200;

export interface ContractMessage {
  id: string;
  threadId: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  from: string;
  to: string[];
  subject: string;
  snippet: string;
  authResults: string | null;
  sentAt: string | null;
  receivedAt: string;
}

export interface ListRequest { cursor: string | null; sinceMs: number; limit: number }
export interface ListResponse { messages: ContractMessage[]; cursor: string | null; more: boolean; expired: boolean }

/** One list call: the thing the core needs from an adapter, real or fake. */
export type ListAdapter = (request: ListRequest) => Promise<ListResponse>;

export class AdapterError extends Error {}

const str = (value: unknown) => (typeof value === "string" ? value : "");
const orNull = (value: unknown) => (typeof value === "string" && value ? value : null);
const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

function messageOf(raw: unknown): ContractMessage {
  if (!raw || typeof raw !== "object") throw new AdapterError("a message is not an object");
  const item = raw as Record<string, unknown>;
  const id = str(item.id).trim();
  const from = str(item.from).trim();
  const receivedAt = str(item.receivedAt);
  if (!id) throw new AdapterError("a message has no id");
  if (!from) throw new AdapterError(`message ${id} has no sender`);
  if (!receivedAt || Number.isNaN(Date.parse(receivedAt))) throw new AdapterError(`message ${id} has no valid receivedAt`);
  return {
    id,
    threadId: orNull(item.threadId),
    messageId: orNull(item.messageId),
    inReplyTo: orNull(item.inReplyTo),
    from,
    to: Array.isArray(item.to) ? item.to.filter((entry): entry is string => typeof entry === "string") : [],
    subject: clip(str(item.subject), SUBJECT_MAX),
    snippet: clip(str(item.snippet), SNIPPET_MAX),
    authResults: orNull(item.authResults),
    sentAt: orNull(item.sentAt),
    receivedAt: new Date(receivedAt).toISOString(),
  };
}

/** Checks what an adapter wrote. Anything off is an error of the round: nothing of it is kept. */
export function parseListResponse(stdout: string): ListResponse {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new AdapterError("the adapter did not answer JSON"); }
  if (!value || typeof value !== "object") throw new AdapterError("the adapter answer is not an object");
  const body = value as Record<string, unknown>;
  const expired = body.expired === true;
  if (!Array.isArray(body.messages)) {
    if (expired) return { messages: [], cursor: null, more: false, expired };
    throw new AdapterError("the adapter answer has no messages list");
  }
  const messages = body.messages.map(messageOf);
  const cursor = body.cursor === null || body.cursor === undefined ? null : str(body.cursor) || null;
  return { messages, cursor, more: body.more === true, expired };
}

/** One read call: the full text of one message, by the id the provider gave it. */
export type ReadAdapter = (id: string) => Promise<string>;

export function parseReadResponse(stdout: string): string {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new AdapterError("the adapter did not answer JSON"); }
  const body = value && typeof value === "object" ? (value as Record<string, unknown>).body : undefined;
  if (typeof body !== "string") throw new AdapterError("the adapter answer has no body text");
  return body;
}

/** Runs the adapter command of a mailbox with one request on stdin and returns its stdout. */
async function runAdapter(box: Mailbox, runner: AdapterRunner, request: Record<string, unknown>): Promise<string> {
  const adapter = box.adapter;
  if (!adapter) throw new AdapterError(`mailbox ${box.name} has no adapter`);
  const executable = adapter.argv[0] ?? "";
  const resolved = executable.includes("/") || executable.includes("\\") ? executable : Bun.which(executable);
  if (!resolved) throw new AdapterError(`the adapter "${executable}" was not found`);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(withoutGatewayToken(process.env))) if (typeof value === "string") env[name] = value;
  Object.assign(env, adapter.env, { TOPICS_MAILBOX: box.name });
  const result: AdapterResult = await runner({ argv: [resolved, ...adapter.argv.slice(1)], env, stdin: JSON.stringify(request) });
  if (result.timedOut) throw new AdapterError("the adapter went over its time limit");
  if (result.exitCode !== 0) throw new AdapterError(`the adapter exited with code ${result.exitCode}`);
  return result.stdout;
}

const defaultRunner = () => createSpawnAdapter({ timeoutMs: LIST_TIMEOUT_MS, pipeGraceMs: 2_000 });

/** The adapter of a mailbox as a command: argv from the setting, the request on stdin. */
export function commandListAdapter(box: Mailbox, runner: AdapterRunner = defaultRunner()): ListAdapter {
  return async (request) => parseListResponse(await runAdapter(box, runner, { op: "list", ...request }));
}

export function commandReadAdapter(box: Mailbox, runner: AdapterRunner = defaultRunner()): ReadAdapter {
  return async (id) => parseReadResponse(await runAdapter(box, runner, { op: "read", id }));
}

/** The optional `draft` op: an empty reply draft for a message. The key is the same on every try, so the adapter can drop a repeat. */
export function commandDraft(box: Mailbox, runner: AdapterRunner = defaultRunner()) {
  return async (request: { key: string; replyTo: string }): Promise<string> => {
    if (!box.adapter?.canDraft) throw new AdapterError(`mailbox ${box.name} cannot prepare drafts`);
    const stdout = await runAdapter(box, runner, { op: "draft", ...request });
    try {
      const id = (JSON.parse(stdout) as { id?: unknown }).id;
      if (typeof id === "string" && id) return id;
    } catch { /* falls to the error below */ }
    throw new AdapterError("the adapter answered no draft id");
  };
}

/**
 * One running `watch`: calls `onBell` for every `{"changed":true}` line and resolves when the process ends, for any
 * reason. It never throws: the supervisor in the core decides to start it again.
 */
export type WatchSource = (onBell: () => void, signal: AbortSignal) => Promise<void>;

/** Reads the bells out of a stream of text chunks: one JSON line each, anything else is ignored. */
export async function readBells(chunks: AsyncIterable<Uint8Array | string>, onBell: () => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  const take = (line: string) => {
    try { if ((JSON.parse(line) as { changed?: unknown } | null)?.changed === true) onBell(); } catch { /* not a bell */ }
  };
  for await (const chunk of chunks) {
    pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) take(line);
  }
  if (pending.trim()) take(pending);
}

/** The `watch` of a mailbox as a long process, killed with the signal. */
export function commandWatchSource(box: Mailbox): WatchSource {
  return async (onBell, signal) => {
    const adapter = box.adapter;
    if (!adapter || signal.aborted) return;
    const executable = adapter.argv[0] ?? "";
    const resolved = executable.includes("/") || executable.includes("\\") ? executable : Bun.which(executable);
    if (!resolved) throw new AdapterError(`the adapter "${executable}" was not found`);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(withoutGatewayToken(process.env))) if (typeof value === "string") env[name] = value;
    Object.assign(env, adapter.env, { TOPICS_MAILBOX: box.name });
    const child = Bun.spawn([resolved, ...adapter.argv.slice(1)], { env, stdin: new TextEncoder().encode(JSON.stringify({ op: "watch" })), stdout: "pipe", stderr: "ignore" });
    const stop = () => { try { child.kill(); } catch { /* already gone */ } };
    signal.addEventListener("abort", stop, { once: true });
    try { await readBells(child.stdout, onBell); await child.exited; } finally { signal.removeEventListener("abort", stop); stop(); }
  };
}
