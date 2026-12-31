/**
 * What the Automations view reads and writes, in one hook.
 *
 * Reads: the hub's model (`/api/hub/automations`, about a megabyte, so it is
 * read when the view opens and again only when the hub's live summary changes,
 * never on a timer), the Jarvis jobs as Topics lists them (`/api/cron/jobs`),
 * the calendar and the queue (to know which «Get it fixed» agents are already at
 * work). Writes: the commands on a job go to Topics' cron routes, the votes and
 * notes to the hub's feedback log, «Get it fixed» to the hub's `fix`. After every
 * write the view reads again what the service says: the screen shows what was
 * read back, never what was hoped for.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../../lib/shell/net';
import { hubFetch, refreshHubLive, useHubLive } from '../../state/hubLive';
import {
  feedbackRowId, fixingKeys, readAutomations, readCronJobs, refusalOf, undoBody, withCronJobs,
  type AutomationRow, type AutomationsModel, type CronJob, type JobCommand,
} from '../../lib/automations';
import { sendJobCommand } from '../../lib/scheduledJobs';
import { readCalendar, type CalendarEntry } from '../../lib/automationsCalendar';

async function getJson(path: string): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const r = await (path.startsWith('/api/hub/') ? hubFetch : apiFetch)(path);
    const body: unknown = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

async function answerOf(request: Promise<Response>): Promise<{ ok: boolean; status: number; error: string | null; body: unknown }> {
  try {
    const r = await request;
    const parsed: unknown = await r.json().catch(() => null);
    const error = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string' ? (parsed as { error: string }).error : null;
    return { ok: r.ok, status: r.status, error, body: parsed };
  } catch {
    return { ok: false, status: 0, error: null, body: null };
  }
}

const send = (path: string, method: 'POST', body: Record<string, unknown>) =>
  answerOf(apiFetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

export interface FeedbackResult {
  error: string | null;
  ref: string | null;
}

export type JobRefusal = { what: JobCommand['kind'] | 'disable'; why: ReturnType<typeof refusalOf> };

export interface AutomationsData {
  rows: AutomationRow[];
  model: AutomationsModel | null;
  /** When the hub's model was last read whole. */
  readAt: number | null;
  /** The hub answers neither the model nor the live summary. */
  hubDown: boolean;
  /** jarvis-channels did not list the Jarvis jobs: their commands are off. */
  gatewayDown: boolean;
  /** The Jarvis jobs are on screen: until then nobody knows which copies Jarvis runs. */
  jobsListed: boolean;
  calendar: CalendarEntry[] | null;
  /** Who runs each dated reminder, by its key, from the hub's model. */
  fixing: ReadonlySet<string>;
  /** When a job was run from here, by key: the receipt the row shows at once. */
  ranAt: Readonly<Record<string, number>>;
  refusal: JobRefusal | null;
  clearRefusal(): void;
  /** Why the last «Get it fixed» pressed on a row did not start; null when none failed. */
  fixRefusal: string | null;
  clearFixRefusal(): void;
  retry(): Promise<void>;
  command(row: AutomationRow, c: JobCommand): Promise<boolean>;
  /** Written and read back (`error` null, `ref` the hub's id of the row, for the undo button), or the hub's reason. */
  feedback(body: Record<string, unknown>): Promise<FeedbackResult>;
  /** Takes back a feedback row by its id; null when done and read back. */
  undo(ref: string): Promise<string | null>;
  fix(key: string): Promise<{ ok: boolean; already: boolean; why: string | null }>;
  /** The same from a row with no room for an answer: a failure goes to `fixRefusal`. */
  fixFromRow(key: string): Promise<void>;
}

/**
 * Nothing of the hub is read while it is not part of the installation
 * (`enabled`); the Jarvis jobs are read anyway when Topics holds a copy of one
 * (`askJarvis`), since jarvis-channels answers without the hub. `describe`
 * words the schedule of a Jarvis job the hub leaves out (a switched-off one).
 */
export function useAutomationsData(enabled: boolean, describe?: (job: CronJob) => string | null, askJarvis = false): AutomationsData {
  const summary = useHubLive().automations;
  const [model, setModel] = useState<AutomationsModel | null>(null);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [modelFailing, setModelFailing] = useState(false);
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [gatewayDown, setGatewayDown] = useState(false);
  const [calendar, setCalendar] = useState<CalendarEntry[] | null>(null);
  const [fixing, setFixing] = useState<Set<string>>(() => new Set());
  const [ranAt, setRanAt] = useState<Record<string, number>>({});
  const [refusal, setRefusal] = useState<JobRefusal | null>(null);
  const [fixRefusal, setFixRefusal] = useState<string | null>(null);
  // Jobs deleted from here: the hub keeps their card until its next round of jarvis-channels.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const alive = useRef(true);

  const readModel = useCallback(async () => {
    const r = await getJson('/api/hub/automations');
    if (!alive.current) return;
    const m = r.ok ? readAutomations(r.body) : null;
    setModelFailing(!m);
    // A failed read keeps the last good model: the band says how old it is.
    if (m) { setModel(m); setReadAt(Date.now()); }
  }, []);

  const readJobs = useCallback(async () => {
    const r = await getJson('/api/cron/jobs');
    if (!alive.current) return;
    const list = r.ok ? readCronJobs(r.body) : null;
    setGatewayDown(!list);
    setJobs(list);
  }, []);

  const readSide = useCallback(async () => {
    const [cal, queue] = await Promise.all([getJson('/api/hub/calendar'), getJson('/api/hub/queue')]);
    if (!alive.current) return;
    if (cal.ok) setCalendar(readCalendar(cal.body));
    if (queue.ok) setFixing(fixingKeys(queue.body));
  }, []);

  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves, not synchronously
    void readModel();
    void readJobs();
    void readSide();
    return () => { alive.current = false; };
  }, [enabled, readModel, readJobs, readSide]);

  useEffect(() => {
    if (enabled || !askJarvis) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once the copy is known: the state is set after the fetch resolves
    void readJobs();
  }, [enabled, askJarvis, readJobs]);

  // The hub pushes its summary only when it changes: a new one means the model changed too.
  const summaryData = summary?.data;
  const firstSummary = useRef(true);
  useEffect(() => {
    if (!enabled || summaryData === undefined) return;
    if (firstSummary.current) { firstSummary.current = false; return; }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reread when the hub pushes a new summary: the state is set after the fetch resolves
    void readModel();
  }, [enabled, summaryData, readModel]);

  const retry = useCallback(async () => {
    await Promise.all([refreshHubLive(), readModel(), readJobs(), readSide()]);
  }, [readModel, readJobs, readSide]);

  const command = useCallback(async (row: AutomationRow, c: JobCommand) => {
    if (!row.jobId) return false;
    setRefusal(null);
    const r = await answerOf(sendJobCommand(row.jobId, c));
    if (!r.ok) {
      setRefusal({ what: c.kind === 'enable' && !c.on ? 'disable' : c.kind, why: refusalOf(r.status || 502, (r.body as { code?: unknown } | null)?.code) });
      await readJobs();
      return false;
    }
    if (c.kind === 'run') setRanAt((prev) => ({ ...prev, [row.key]: Date.now() }));
    if (c.kind === 'remove') setRemoved((prev) => new Set(prev).add(row.key));
    await readJobs();
    // The hub reads jarvis-channels on its own round: the run's outcome reaches the model a little later.
    if (c.kind !== 'enable') window.setTimeout(() => { void readModel(); }, 1500);
    return true;
  }, [readJobs, readModel]);

  const feedback = useCallback(async (body: Record<string, unknown>): Promise<FeedbackResult> => {
    const r = await send('/api/hub/feedback', 'POST', body);
    if (!r.ok) return { error: r.error ?? `HTTP ${r.status || 502}`, ref: null };
    await Promise.all([readModel(), refreshHubLive()]);
    return { error: null, ref: feedbackRowId(r.body) };
  }, [readModel]);

  const undo = useCallback(async (ref: string) => {
    const r = await send('/api/hub/feedback', 'POST', undoBody(ref));
    if (!r.ok) return r.error ?? `HTTP ${r.status || 502}`;
    await Promise.all([readModel(), refreshHubLive()]);
    return null;
  }, [readModel]);

  const fix = useCallback(async (key: string) => {
    const r = await send('/api/hub/fix', 'POST', { key });
    const b = r.body as { already?: unknown } | null;
    if (r.ok) setFixing((prev) => new Set(prev).add(key));
    return { ok: r.ok, already: r.ok && b?.already === true, why: r.ok ? null : r.error ?? `HTTP ${r.status || 502}` };
  }, []);

  const fixFromRow = useCallback(async (key: string) => {
    setFixRefusal(null);
    const r = await fix(key);
    if (!r.ok && alive.current) setFixRefusal(r.why ?? '');
  }, [fix]);

  const rows = useMemo(
    () => withCronJobs(model?.rows ?? [], jobs, describe).filter((r) => !removed.has(r.key)),
    [model, jobs, describe, removed],
  );
  const hubDown = enabled && (modelFailing || summary?.error !== undefined);
  const clearRefusal = useCallback(() => setRefusal(null), []);
  const clearFixRefusal = useCallback(() => setFixRefusal(null), []);

  return { rows, model, readAt, hubDown, gatewayDown, jobsListed: jobs !== null, calendar, fixing, ranAt, refusal, clearRefusal, fixRefusal, clearFixRefusal, retry, command, feedback, undo, fix, fixFromRow };
}
