/**
 * WHAT A CHAT HAS AT WORK NOW, kept fresh for the strip under the chat
 * (chat-live-work). The server says which rows (`GET /api/topics/:id/live-work`);
 * the frames that already exist say when to ask again, and nothing polls:
 *
 *   - `scripts:output` carries the line a command is printing: its row's
 *     preview changes in place, with no request;
 *   - a process started, ended or found its port (`scripts:updated`,
 *     `background:changed`), a sub-agent changed phase (`terminal:sessions`),
 *     a turn started or ended (`stream:start`, `stream:end`), the hooks moved a
 *     CLI child to another tool (`session:state`), the socket came back: the
 *     rows are read again, at most once every half second;
 *   - a native child's tool calls reach a window only for a topic it holds
 *     (`holdTopic`): held while its row is live, its preview follows them.
 *
 * An ended row leaves when the server said it would (`goneInMs`), a minute
 * after its end: a reload asks the server again, which counts from the end,
 * so it does not bring the row back for longer.
 */
import { useEffect, useRef, useState } from 'react';
import { liveWorkApi } from '../lib/api';
import { subscribeFrames, subscribeLifecycle } from '../lib/wsFrameBus';
import { useChildrenOf } from './childWork';
import { holdTopic } from './topicSubscriptions';
import type { LiveWorkRow } from '../../../shared/live-work';

const REFETCH_MS = 500;
const PREVIEW_CHARS = 200;

/** A tool call as one line, the way the server writes a CLI child's: `Bash: npm test`. */
export function toolCallLine(name: string, args: unknown): string {
  const o = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  for (const key of ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt']) {
    const v = o[key];
    if (typeof v !== 'string' || !v.trim()) continue;
    const one = v.trim().replace(/\s+/g, ' ');
    return `${name}: ${one.length > PREVIEW_CHARS ? one.slice(0, PREVIEW_CHARS) : one}`;
  }
  return name;
}

/** The rows with one row's preview changed. The same array when nothing changes. */
export function withPreview(rows: readonly LiveWorkRow[], id: string, preview: string): readonly LiveWorkRow[] {
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0 || rows[i]!.preview === preview) return rows;
  const next = rows.slice();
  next[i] = { ...rows[i]!, preview };
  return next;
}

/** An ended row the person dismissed is not shown; a live one always is (its dismissal is from an earlier life). */
export function visibleRows(rows: readonly LiveWorkRow[], dismissed: readonly string[]): readonly LiveWorkRow[] {
  if (!dismissed.length) return rows;
  const out = rows.filter((r) => !(r.kind === 'agent' && r.state === 'ended' && dismissed.includes(r.id)));
  return out.length === rows.length ? rows : out;
}

/** The part of a `scripts:updated` snapshot that can change this chat's rows: its own processes, the ones no chat owns, the ones on screen. */
export function scriptsKey(scripts: unknown, topicId: string, rows: readonly LiveWorkRow[]): string | null {
  if (!Array.isArray(scripts)) return null;
  const shown = new Set(rows.map((r) => r.id));
  const mine = (scripts as { processId?: string; status?: unknown; ports?: unknown; topicId?: string }[])
    .filter((s) => !s.topicId || s.topicId === topicId || shown.has(s.processId ?? ''));
  return JSON.stringify(mine.map((s) => [s.processId, s.status, s.ports]));
}

/**
 * Whether a frame is about this chat. These frames reach every window for every chat: a chat that reads its rows on
 * all of them turns one busy chat into a read per open chat. `scripts:updated` is judged apart, by `scriptsKey`.
 */
export function concernsChat(
  frame: { type?: string; topicId?: unknown },
  topicId: string,
  rows: readonly LiveWorkRow[],
): boolean {
  switch (frame.type) {
    case 'background:changed':
      return frame.topicId === topicId;
    // A frame that names no chat may be about this one.
    case 'stream:start':
    case 'stream:end':
      return typeof frame.topicId !== 'string' || frame.topicId === topicId || rows.some((r) => r.id === frame.topicId);
    // Every Claude session's hooks and terminals: only a CLI child here makes them worth a read.
    case 'terminal:sessions':
    case 'session:state':
      return rows.some((r) => r.kind === 'agent' && r.runtime === 'cli' && r.state !== 'ended');
    default:
      return true;
  }
}

export function useLiveWork(topicId: string): readonly LiveWorkRow[] {
  const [rows, setRows] = useState<readonly LiveWorkRow[]>([]);
  // A new child of this chat is not on screen yet, so no frame filter can see it: the shared roster of children does.
  const childrenKey = useChildrenOf(topicId).map((c) => `${c.id}:${c.state}`).join(' ');
  const seenChildren = useRef(childrenKey);
  const askAgain = useRef<() => void>(() => {});
  useEffect(() => {
    if (seenChildren.current === childrenKey) return;
    seenChildren.current = childrenKey;
    askAgain.current();
  }, [childrenKey]);
  useEffect(() => {
    let alive = true;
    let current: readonly LiveWorkRow[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let again = false;
    const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const holds = new Map<string, () => void>();

    const show = (next: readonly LiveWorkRow[]) => {
      if (!alive || next === current) return;
      current = next;
      setRows(next);
      // A live native child's tool calls come to this window only while it holds its topic.
      const want = new Set(next.filter((r) => r.kind === 'agent' && r.runtime === 'topics' && r.state !== 'ended').map((r) => r.id));
      for (const [id, release] of holds) if (!want.has(id)) { release(); holds.delete(id); }
      for (const id of want) if (!holds.has(id)) holds.set(id, holdTopic(id));
    };
    const apply = (next: readonly LiveWorkRow[]) => {
      for (const t of expiryTimers.values()) clearTimeout(t);
      expiryTimers.clear();
      for (const r of next) {
        if (r.kind !== 'agent' || r.state !== 'ended' || typeof r.goneInMs !== 'number') continue;
        const id = r.id;
        // A delay past 2^31-1 ms overflows in a browser and fires at once.
        expiryTimers.set(id, setTimeout(() => { expiryTimers.delete(id); show(current.filter((x) => x.id !== id)); }, Math.min(r.goneInMs, 2 ** 31 - 1)));
      }
      show(next);
    };
    const load = async () => {
      if (inFlight) { again = true; return; }
      inFlight = true;
      try {
        const answer = await liveWorkApi.get(topicId);
        if (alive) apply(answer.rows);
      } catch {
        // The rows on screen stay: the next frame asks again.
      } finally {
        inFlight = false;
        if (again && alive) { again = false; void load(); }
      }
    };
    const soon = () => {
      if (!timer && alive) timer = setTimeout(() => { timer = null; void load(); }, REFETCH_MS);
    };

    void load();
    const offOutput = subscribeFrames((f) => {
      const { processId, line } = f as { processId?: unknown; line?: unknown };
      if (typeof processId === 'string' && typeof line === 'string') show(withPreview(current, processId, line));
    }, { types: ['scripts:output'] });
    const offTools = subscribeFrames((f) => {
      const { topicId: child, toolCall } = f as { topicId?: unknown; toolCall?: { name?: unknown; args?: unknown } };
      if (typeof child !== 'string' || typeof toolCall?.name !== 'string') return;
      if (current.some((r) => r.kind === 'agent' && r.id === child && r.state !== 'ended')) {
        show(withPreview(current, child, toolCallLine(toolCall.name, toolCall.args)));
      }
    }, { types: ['stream:tool_call'] });
    askAgain.current = soon;
    let processes: string | null = null;
    const offChanges = subscribeFrames((f) => {
      const frame = f as { type?: string; topicId?: unknown; scripts?: unknown };
      if (frame.type === 'scripts:updated') {
        const next = scriptsKey(frame.scripts, topicId, current);
        if (next !== null && next === processes) return;
        processes = next;
      } else if (!concernsChat(frame, topicId, current)) return;
      soon();
    }, { types: ['scripts:updated', 'background:changed', 'terminal:sessions', 'stream:start', 'stream:end', 'session:state'] });
    const offSocket = subscribeLifecycle((e) => { if (e === 'open') soon(); });

    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      for (const t of expiryTimers.values()) clearTimeout(t);
      for (const release of holds.values()) release();
      offOutput(); offTools(); offChanges(); offSocket();
    };
  }, [topicId]);
  return rows;
}
