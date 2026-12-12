/**
 * What the Automations view reads and writes, in one hook.
 *
 * Reads: the hub's model (`/api/hub/automations`, about a megabyte, so it is
 * read when the view opens and again only when the hub's live summary changes,
 * never on a timer), the calendar and the queue (to know which «Risolvi tu»
 * agents are already at work). Writes: the votes and notes to the hub's
 * feedback log, «Risolvi tu» to the hub's `fix`. After every
 * write the view reads again what the service says: the screen shows what was
 * read back, never what was hoped for.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../lib/shell/net';
import { refreshHubLive, useHubLive } from '../../state/hubLive';
import {
  feedbackRowId, fixingKeys, readAutomations, undoBody, type AutomationRow, type AutomationsModel,
} from '../../lib/automations';
import { readCalendar, type CalendarEntry } from '../../lib/automationsCalendar';

async function getJson(path: string): Promise<{ ok: boolean; body: unknown }> {
  try {
    const r = await apiFetch(path);
    const body: unknown = await r.json().catch(() => null);
    return { ok: r.ok, body };
  } catch {
    return { ok: false, body: null };
  }
}

async function post(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; error: string | null; body: unknown }> {
  try {
    const r = await apiFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await r.json().catch(() => null);
    const error = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string' ? (parsed as { error: string }).error : null;
    return { ok: r.ok, status: r.status, error, body: parsed };
  } catch {
    return { ok: false, status: 0, error: null, body: null };
  }
}

const NO_ROWS: AutomationRow[] = [];

export interface FeedbackResult {
  error: string | null;
  ref: string | null;
}

export interface AutomationsData {
  rows: AutomationRow[];
  model: AutomationsModel | null;
  /** When the hub's model was last read whole. */
  readAt: number | null;
  /** The hub answers neither the model nor the live summary. */
  hubDown: boolean;
  calendar: CalendarEntry[] | null;
  /** Who runs each dated reminder, by its key, from the hub's model. */
  fixing: ReadonlySet<string>;
  retry(): Promise<void>;
  /** Written and read back (`error` null, `ref` the hub's id of the row, for the undo button), or the hub's reason. */
  feedback(body: Record<string, unknown>): Promise<FeedbackResult>;
  /** Takes back a feedback row by its id; null when done and read back. */
  undo(ref: string): Promise<string | null>;
  fix(key: string): Promise<{ ok: boolean; already: boolean; why: string | null }>;
}

export function useAutomationsData(): AutomationsData {
  const summary = useHubLive().automations;
  const [model, setModel] = useState<AutomationsModel | null>(null);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [modelFailing, setModelFailing] = useState(false);
  const [calendar, setCalendar] = useState<CalendarEntry[] | null>(null);
  const [fixing, setFixing] = useState<Set<string>>(() => new Set());
  const alive = useRef(true);

  const readModel = useCallback(async () => {
    const r = await getJson('/api/hub/automations');
    if (!alive.current) return;
    const m = r.ok ? readAutomations(r.body) : null;
    setModelFailing(!m);
    // A failed read keeps the last good model: the band says how old it is.
    if (m) { setModel(m); setReadAt(Date.now()); }
  }, []);

  const readSide = useCallback(async () => {
    const [cal, queue] = await Promise.all([getJson('/api/hub/calendar'), getJson('/api/hub/queue')]);
    if (!alive.current) return;
    if (cal.ok) setCalendar(readCalendar(cal.body));
    if (queue.ok) setFixing(fixingKeys(queue.body));
  }, []);

  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves, not synchronously
    void readModel();
    void readSide();
    return () => { alive.current = false; };
  }, [readModel, readSide]);

  // The hub pushes its summary only when it changes: a new one means the model changed too.
  const summaryData = summary?.data;
  const firstSummary = useRef(true);
  useEffect(() => {
    if (summaryData === undefined) return;
    if (firstSummary.current) { firstSummary.current = false; return; }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reread when the hub pushes a new summary: the state is set after the fetch resolves
    void readModel();
  }, [summaryData, readModel]);

  const retry = useCallback(async () => {
    await Promise.all([refreshHubLive(), readModel(), readSide()]);
  }, [readModel, readSide]);

  const feedback = useCallback(async (body: Record<string, unknown>): Promise<FeedbackResult> => {
    const r = await post('/api/hub/feedback', body);
    if (!r.ok) return { error: r.error ?? `HTTP ${r.status || 502}`, ref: null };
    await Promise.all([readModel(), refreshHubLive()]);
    return { error: null, ref: feedbackRowId(r.body) };
  }, [readModel]);

  const undo = useCallback(async (ref: string) => {
    const r = await post('/api/hub/feedback', undoBody(ref));
    if (!r.ok) return r.error ?? `HTTP ${r.status || 502}`;
    await Promise.all([readModel(), refreshHubLive()]);
    return null;
  }, [readModel]);

  const fix = useCallback(async (key: string) => {
    const r = await post('/api/hub/fix', { key });
    const b = r.body as { already?: unknown } | null;
    if (r.ok) setFixing((prev) => new Set(prev).add(key));
    return { ok: r.ok, already: r.ok && b?.already === true, why: r.ok ? null : r.error ?? `HTTP ${r.status || 502}` };
  }, []);

  const rows = model?.rows ?? NO_ROWS;
  const hubDown = modelFailing || summary?.error !== undefined;

  return { rows, model, readAt, hubDown, calendar, fixing, retry, feedback, undo, fix };
}
