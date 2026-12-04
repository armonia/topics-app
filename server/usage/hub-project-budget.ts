/**
 * THE USAGE HUB'S PROJECT BUDGETS, seen from Topics.
 *
 * The hub keeps one weekly budget per project (`budgetPct`, share of the
 * Claude week) and the project's measured share (`claude` in `/api/live`).
 * Two things here read or write it:
 *
 * - THE WEEKLY BRAKE. `turnGate` refuses a sub-agent spawn (and a message to a
 *   child) of a project past its weekly budget. Before 03/12 only the 24-hour
 *   limit of Topics was asked, which a project with no `project_quota` row
 *   never hits: a night of sub-agents took 274M Opus tokens and every account
 *   to its 429. The snapshot is read at most once a minute, the gate itself
 *   stays synchronous. FAIL OPEN: no hub, no snapshot or one older than
 *   {@link SNAPSHOT_MAX_AGE_MS} blocks nobody.
 * - THE DEFAULT OF A CHAT PROJECT. A project born from `create_project` in a
 *   chat that is not a board card starts on the hub at low priority with a
 *   small budget ({@link CHAT_PROJECT_DEFAULTS}). A project the hub already
 *   knows is never touched.
 *
 * Nothing is read or written until the server wires a source
 * (`configureHubProjectBudget`, boot): a unit test never knocks on the real hub.
 */
import type { Database } from "bun:sqlite";
import { boardTaskForSession } from "../services/agent-census";

export interface HubBudgetedProject {
  name: string;
  /** Substrings of the folder written like Claude Code's project dirs (hub `matchBudget`). */
  match: string[];
  budgetPct: number;
  /** The project's share of the Claude week, in percent. */
  claudePct: number;
}

interface Source { base: () => string | null; fetchImpl?: typeof fetch }

/** Re-read no more often than this: the hub recomputes `/api/live` every few minutes anyway. */
const FRESH_MS = 60_000;
/** An old snapshot is no longer a fact: past this the brake opens until the hub answers again. */
export const SNAPSHOT_MAX_AGE_MS = 15 * 60_000;
const TIMEOUT_MS = 2_000;

/** A project a chat creates on the fly: low priority, 5% of the week (decided 03/12). */
export const CHAT_PROJECT_DEFAULTS = { priority: "bassa", budgetPct: 5 } as const;

let source: Source | null = null;
let snapshot: { at: number; projects: HubBudgetedProject[] } | null = null;
let inflight: Promise<void> | null = null;

/** Wires (or with null unwires) the hub this server talks to. Clears the snapshot. */
export function configureHubProjectBudget(s: Source | null): void {
  source = s;
  snapshot = null;
  inflight = null;
}

/** @internal Test seam: a snapshot as if just read. */
export function setHubBudgetSnapshotForTests(projects: HubBudgetedProject[] | null, at: number = Date.now()): void {
  snapshot = projects ? { at, projects } : null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** The budgeted projects out of `/api/project-settings` and their share out of `/api/live`. */
export function parseHubBudgets(settings: unknown, live: unknown): HubBudgetedProject[] {
  const projects = (settings as { projects?: unknown } | null)?.projects;
  if (!projects || typeof projects !== "object") return [];
  const liveRows = (live as { projects?: unknown } | null)?.projects;
  const share = new Map<string, number>();
  if (Array.isArray(liveRows)) {
    for (const r of liveRows) {
      const name = (r as { name?: unknown })?.name;
      const claude = num((r as { claude?: unknown })?.claude);
      if (typeof name === "string" && claude != null) share.set(name, claude);
    }
  }
  const out: HubBudgetedProject[] = [];
  for (const [name, raw] of Object.entries(projects as Record<string, unknown>)) {
    const b = raw as { budgetPct?: unknown; match?: unknown } | null;
    const budgetPct = num(b?.budgetPct);
    if (budgetPct == null || budgetPct <= 0) continue;
    const rawMatch: unknown = b?.match;
    const match = Array.isArray(rawMatch) ? rawMatch.filter((m): m is string => typeof m === "string" && m.length > 0) : [];
    out.push({ name, match: match.length ? match : [name], budgetPct, claudePct: share.get(name) ?? 0 });
  }
  return out;
}

async function getJson(base: string, path: string, f: typeof fetch): Promise<unknown> {
  const res = await f(`${base}/api/${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
}

/** Reads the hub when the snapshot is older than a minute. Never throws; a failure keeps the last snapshot. */
export async function refreshHubProjectBudget(now: number = Date.now()): Promise<void> {
  if (!source) return;
  if (snapshot && now - snapshot.at < FRESH_MS) return;
  if (inflight) return inflight;
  const { base, fetchImpl } = source;
  inflight = (async () => {
    const b = base();
    if (!b) return;
    const f = fetchImpl ?? fetch;
    try {
      const [settings, live] = await Promise.all([getJson(b, "project-settings", f), getJson(b, "live", f)]);
      snapshot = { at: Date.now(), projects: parseHubBudgets(settings, live) };
    } catch { /* hub down or slow: the brake stays as it was, then opens with age */ }
  })().finally(() => { inflight = null; });
  return inflight;
}

/** Claude Code names a project dir after its cwd with `/`, `\` and `.` as `-` (hub `sanitizeCwd`). */
const asProjectDir = (folder: string): string => folder.replace(/[\\/.]/g, "-");

/** The hub project of `folder` when it is at or past its weekly budget, else null (also when unknown). */
export function weeklyBudgetOverrun(folder: string | null | undefined, now: number = Date.now()): HubBudgetedProject | null {
  if (!folder || !snapshot || now - snapshot.at > SNAPSHOT_MAX_AGE_MS) return null;
  const dir = asProjectDir(folder);
  const p = snapshot.projects.find((x) => x.match.some((m) => dir.includes(m)));
  return p && p.claudePct >= p.budgetPct ? p : null;
}

export function weeklyBudgetRefusal(p: HubBudgetedProject): string {
  return `In pausa: il progetto ${p.name} ha superato il suo budget settimanale (${p.claudePct}% della settimana, budget ${p.budgetPct}%)`;
}

/**
 * Registers a project a chat just created on the hub with {@link CHAT_PROJECT_DEFAULTS},
 * unless the hub already has an entry under that name. Best effort, never throws.
 */
export async function seedChatProjectOnHub(name: string): Promise<"seeded" | "exists" | "off" | "failed"> {
  const b = source?.base();
  if (!source || !b || !name) return "off";
  const f = source.fetchImpl ?? fetch;
  try {
    const settings = await getJson(b, "project-settings", f) as { projects?: Record<string, unknown> } | null;
    if (settings?.projects && Object.prototype.hasOwnProperty.call(settings.projects, name)) return "exists";
    const res = await f(`${b}/api/project-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, ...CHAT_PROJECT_DEFAULTS }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return "failed";
    snapshot = null; // the next gate reads the new budget
    return "seeded";
  } catch {
    return "failed";
  }
}

/** `seedChatProjectOnHub` for a project created by `sessionKey`, skipped when that session works a board card. */
export function seedChatProjectUnlessCard(db: Database | null | undefined, sessionKey: string, name: string): void {
  try {
    if (db && boardTaskForSession(db, sessionKey)) return;
  } catch { /* unknown: treat as a chat */ }
  void seedChatProjectOnHub(name).then((r) => {
    if (r === "failed") console.warn(`[hub-project-budget] could not register ${name} on the hub`);
  });
}
