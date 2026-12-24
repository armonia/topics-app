/**
 * The short rows of `list_tasks`. The full list (title, description, two ids per
 * row) grew past what an agent can read, so agents went to sqlite3 instead.
 * One row is: short id, status, title, machine, why it waits.
 */

/** The whole answer stays under this, whatever the board holds. */
export const LIST_TASKS_MAX_CHARS = 9_500;
const TITLE_MAX = 70;
const REASON_MAX = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What needs a look first; `done` is history and is the first to be cut. */
const STATUS_ORDER = ["review", "in_progress", "todo", "backlog", "done"];

export interface ListedTask {
  id?: string;
  text?: string;
  description?: string | null;
  status?: string;
  projectId?: string;
  project_id?: string;
  parentTaskId?: string | null;
  parent_task_id?: string | null;
  machineId?: string | null;
  runComputerName?: string | null;
  blockedBy?: { id: string; text: string; status: string } | null;
  dispatchDeferredUntil?: string | null;
  waitReason?: string | null;
  dispatchState?: string | null;
  dispatchError?: string | null;
  humanAsk?: string | null;
  queueReason?: { kind?: string } | null;
}

const clip = (value: string, max: number): string => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Eight characters when they name the row alone; the whole id otherwise. */
function shortIds(tasks: ListedTask[]): (id: string) => string {
  const seen = new Map<string, number>();
  for (const t of tasks) if (t.id) seen.set(t.id.slice(0, 8), (seen.get(t.id.slice(0, 8)) ?? 0) + 1);
  return (id) => (UUID.test(id) && (seen.get(id.slice(0, 8)) ?? 0) <= 1 ? id.slice(0, 8) : id);
}

function waitingOn(t: ListedTask, short: (id: string) => string, now: number): string | null {
  if (t.status === "done") return null;
  if (t.humanAsk) return `asks a person: ${t.humanAsk}`;
  if (t.blockedBy && t.blockedBy.status !== "done") return `waits for ${short(t.blockedBy.id)} «${t.blockedBy.text}»`;
  if (t.dispatchDeferredUntil && Date.parse(t.dispatchDeferredUntil) > now) {
    return `waits until ${t.dispatchDeferredUntil.slice(5, 16)}Z${t.waitReason ? `: ${t.waitReason}` : ""}`;
  }
  if (t.dispatchState === "needs_input") return "needs an answer";
  if (t.dispatchError) return t.dispatchError;
  return t.queueReason?.kind ? `queue: ${t.queueReason.kind}` : null;
}

/** `query` matches the title, the description, or the start of the id. */
export function filterListedTasks<T extends ListedTask>(tasks: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return tasks;
  return tasks.filter((t) =>
    `${t.text ?? ""}\n${t.description ?? ""}`.toLowerCase().includes(needle) || !!t.id?.toLowerCase().startsWith(needle));
}

export function formatTaskList(tasks: ListedTask[], opts: { allProjects?: boolean; now?: number } = {}): string {
  const short = shortIds(tasks);
  const now = opts.now ?? Date.now();
  const rank = (t: ListedTask) => {
    const at = STATUS_ORDER.indexOf(t.status ?? "");
    return at < 0 ? STATUS_ORDER.length : at;
  };
  const rows = [...tasks].sort((a, b) => rank(a) - rank(b)).map((t) => {
    const parent = t.parentTaskId ?? t.parent_task_id ?? null;
    const machine = t.runComputerName ?? t.machineId ?? null;
    const wait = waitingOn(t, short, now);
    return [
      `${t.id ? short(t.id) : "?"} [${t.status}] ${clip(t.text ?? "", TITLE_MAX)}`,
      ...(parent ? [`step of=${short(parent)}`] : []),
      ...(machine ? [`@${clip(machine, 24)}`] : []),
      ...(opts.allProjects ? [`project=${t.projectId ?? t.project_id ?? "?"}`] : []),
      ...(wait ? [`(${clip(wait, REASON_MAX)})`] : []),
    ].join(" ");
  });

  // Room kept for the line that says what was left out.
  const budget = LIST_TASKS_MAX_CHARS - 300;
  let used = 0;
  let shown = 0;
  while (shown < rows.length && used + rows[shown]!.length + 1 <= budget) used += rows[shown++]!.length + 1;
  if (shown === rows.length) return rows.join("\n");
  const counts = new Map<string, number>();
  for (const t of tasks) counts.set(t.status ?? "?", (counts.get(t.status ?? "?") ?? 0) + 1);
  const totals = [...counts].map(([status, n]) => `${status} ${n}`).join(", ");
  return `${rows.slice(0, shown).join("\n")}\n… ${rows.length - shown} more not shown (${tasks.length} in all: ${totals}). Narrow with status= or query=.`;
}
