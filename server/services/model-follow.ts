/**
 * Saved model choices follow the successor model (MSEL-14).
 *
 * WHY. A release used to reach nobody: on 21/12/2026 Opus 5.6 and Sonnet 5.6
 * shipped, the picker learned them, and 578 chats, the default in Settings, the
 * board's dispatch model and the reviewer pair stayed on 5.5, because a choice
 * is a string saved in a row and nothing ever rewrote it. Codex declares its
 * own successors (`upgrade.model` in `~/.codex/models_cache.json`) and Topics
 * only drew them.
 *
 * THE RULE. When a line gains a newer version, the choices equal to the
 * version that was newest just before move to the new one:
 * - a Claude line is a family (`opus`, `sonnet`, ...): never another tier;
 * - a Codex line is a model that DECLARES an upgrade: never a guess from names;
 * - `[1m]` and the `runtime:` prefix are kept;
 * - a deliberately older choice never moves, and a person who picks the old
 *   version again keeps it until the next release (the state below remembers
 *   which release was followed, so a choice moves once);
 * - a chat with a turn in flight, or bound to a card in progress, waits (a
 *   switch mid-work throws the prompt cache away); so does a choice for the
 *   Claude Code runtime while that CLI does not name the new id. Both are kept
 *   as `pending` and move at a later check.
 *
 * Pure planning plus one transaction; the network (live list, probe), the
 * clock and the broadcasts are injected (`model-follow-wiring.ts`).
 */
import type { Database } from "bun:sqlite";
import { parseClaudeModelId, type ClaudeFamily } from "../../shared/claude-model-id";

/** A first run adopts a release this young as "just happened"; an older one is only recorded. */
export const FIRST_RUN_FRESH_MS = 30 * 24 * 60 * 60_000;

const CLAUDE_FAMILIES: readonly ClaudeFamily[] = ["opus", "sonnet", "haiku", "fable"];

/** The rows of `/v1/models` the planner reads (`LiveModel` in native/model-catalog.ts). */
export interface LiveRow {
  id: string;
  createdAt: string | null;
}

/** A Codex cache row (`readCodexUpgrades`): `replacement` is the declared `upgrade.model`. */
export interface CodexRow {
  slug: string;
  replacement?: string;
  /** Offered in the picker. A retiring model is hidden; only a listed target is followed. Absent = listed. */
  listed?: boolean;
}

export interface PendingPin {
  ref: string;
  from: string;
}

export interface FollowStateRow {
  line: string;
  followed: string;
  previous: string | null;
  pending: PendingPin[];
}

/** What one line does this check. */
export interface FollowStep {
  line: string;
  vendor: "claude" | "codex";
  to: string;
  /** Choices equal to one of these move (the previous newest). */
  from: string[];
  /** Choices skipped at an earlier check that still owe the move. */
  pending: PendingPin[];
}

export type PinRuntime = "cli" | "native" | "codex" | "any";

/** One saved model choice: where it lives and what it says. */
export interface Pin {
  /** `table:key[:field]`, stable across checks. */
  ref: string;
  table: PinTable;
  key: string;
  /** Only for `board_workflow_rules.reviewer_models`, a JSON object. */
  field?: string;
  value: string;
  runtime: PinRuntime;
  /** Set when the choice must not move now. */
  busy?: "turn_in_flight" | "card_in_progress";
}

export type PinTable =
  | "app_settings"
  | "topics"
  | "tasks"
  | "board_settings"
  | "agent_profiles"
  | "board_workflow_rules"
  | "readable_view_settings";

export interface Move {
  pin: Pin;
  line: string;
  to: string;
}

export interface MovePlan {
  moves: Move[];
  /** Per line: the choices that wait for a later check. */
  deferred: Map<string, PendingPin[]>;
}

// ── Parsing ─────────────────────────────────────────────────────────────────

/** `claude-code:claude-opus-5-5[1m]` -> prefix `claude-code:`, bare `claude-opus-5-5`, long. */
export function splitPin(value: string): { prefix: string; bare: string; long: boolean } {
  const m = /^([a-z][a-z0-9-]*:)(.+)$/.exec(value.trim());
  const prefix = m ? m[1]! : "";
  const rest = m ? m[2]! : value.trim();
  const long = /\[1m\]$/i.test(rest);
  return { prefix, bare: long ? rest.slice(0, -4) : rest, long };
}

function sameVersion(vendor: FollowStep["vendor"], bare: string, target: string): boolean {
  if (vendor === "codex") return bare === target;
  const a = parseClaudeModelId(bare);
  const b = parseClaudeModelId(target);
  return a !== null && b !== null && a.family === b.family && a.rank === b.rank;
}

function runtimeOfPrefix(prefix: string): PinRuntime {
  if (prefix === "claude-code:") return "cli";
  if (prefix === "topics:") return "native";
  if (prefix === "codex:") return "codex";
  return "any";
}

// ── Planning ────────────────────────────────────────────────────────────────

/** Newest first; at the same version the undated id wins (`claude-haiku-4-5` over `-20251001`). */
function newestRows(rows: readonly LiveRow[], family: ClaudeFamily): LiveRow[] {
  return rows
    .filter((r) => parseClaudeModelId(r.id)?.family === family)
    .sort((a, b) => parseClaudeModelId(b.id)!.rank - parseClaudeModelId(a.id)!.rank || a.id.length - b.id.length);
}

/**
 * The Claude lines that move this check. A line with no state adopts the
 * immediate predecessor as "previous newest" only when the new release is at
 * most {@link FIRST_RUN_FRESH_MS} old; otherwise it records the state and
 * moves nothing (a step with no `from`).
 */
export function planClaude(rows: readonly LiveRow[], states: ReadonlyMap<string, FollowStateRow>, now: number): FollowStep[] {
  const steps: FollowStep[] = [];
  for (const family of CLAUDE_FAMILIES) {
    const ordered = newestRows(rows, family);
    const newest = ordered[0];
    if (!newest) continue;
    const rank = parseClaudeModelId(newest.id)!.rank;
    const line = `claude:${family}`;
    const st = states.get(line);
    if (!st) {
      const predecessor = ordered.find((r) => parseClaudeModelId(r.id)!.rank < rank);
      const created = newest.createdAt ? Date.parse(newest.createdAt) : NaN;
      const fresh = Number.isFinite(created) && now - created <= FIRST_RUN_FRESH_MS;
      steps.push({ line, vendor: "claude", to: newest.id, from: fresh && predecessor ? [predecessor.id] : [], pending: [] });
      continue;
    }
    const followedRank = parseClaudeModelId(st.followed)?.rank ?? -1;
    if (followedRank < rank) steps.push({ line, vendor: "claude", to: newest.id, from: [st.followed], pending: st.pending });
    else if (st.pending.length > 0) steps.push({ line, vendor: "claude", to: st.followed, from: [], pending: st.pending });
  }
  return steps;
}

/**
 * The Codex lines that move this check: only a model that declares
 * `upgrade.model`, and only to a target the same catalog lists.
 */
export function planCodex(models: readonly CodexRow[], states: ReadonlyMap<string, FollowStateRow>): FollowStep[] {
  const listed = new Set(models.filter((m) => m.listed !== false).map((m) => m.slug));
  const steps: FollowStep[] = [];
  for (const m of models) {
    if (!m.replacement || !listed.has(m.replacement) || m.replacement === m.slug) continue;
    const line = `codex:${m.slug}`;
    const st = states.get(line);
    if (!st || st.followed !== m.replacement) steps.push({ line, vendor: "codex", to: m.replacement, from: [m.slug], pending: st?.pending ?? [] });
    else if (st.pending.length > 0) steps.push({ line, vendor: "codex", to: st.followed, from: [], pending: st.pending });
  }
  return steps;
}

/**
 * Which choices move, which wait. `cliHas` answers whether the installed
 * Claude Code names an id: a choice that may run on that CLI moves only then.
 * The bare id is what is asked: the CLI reads `[1m]` as a suffix of any id
 * (the saved `claude-opus-5-5[1m]` runs, and the binary has no such literal).
 */
export function planMoves(steps: readonly FollowStep[], pins: readonly Pin[], cliHas: (id: string) => boolean): MovePlan {
  const moves: Move[] = [];
  const deferred = new Map<string, PendingPin[]>();
  const taken = new Set<string>();
  for (const step of steps) {
    const owed = new Map(step.pending.map((p) => [p.ref, p.from]));
    const waiting: PendingPin[] = [];
    for (const pin of pins) {
      if (taken.has(pin.ref)) continue;
      const { bare } = splitPin(pin.value);
      const from = step.from.find((f) => sameVersion(step.vendor, bare, f))
        ?? (owed.has(pin.ref) && sameVersion(step.vendor, bare, owed.get(pin.ref)!) ? owed.get(pin.ref)! : undefined);
      if (from === undefined) continue;
      if (step.vendor === "codex" ? pin.runtime === "cli" || pin.runtime === "native" : pin.runtime === "codex") continue;
      const cliBlocked = step.vendor === "claude" && pin.runtime !== "native" && !cliHas(step.to);
      if (pin.busy || cliBlocked) {
        waiting.push({ ref: pin.ref, from });
        continue;
      }
      taken.add(pin.ref);
      moves.push({ pin, line: step.line, to: step.to });
    }
    deferred.set(step.line, waiting);
  }
  return { moves, deferred };
}

/** The new value of a choice: same prefix, same `[1m]`, new id. */
export function movedValue(value: string, to: string): string {
  const { prefix, long } = splitPin(value);
  return `${prefix}${to}${long ? "[1m]" : ""}`;
}

// ── Reading the database ───────────────────────────────────────────────────

export function readFollowStates(db: Database): Map<string, FollowStateRow> {
  const rows = db.query("SELECT line, followed, previous, pending FROM model_follow_state").all() as Array<{ line: string; followed: string; previous: string | null; pending: string }>;
  const out = new Map<string, FollowStateRow>();
  for (const r of rows) {
    let pending: PendingPin[] = [];
    try {
      const parsed = JSON.parse(r.pending) as unknown;
      if (Array.isArray(parsed)) pending = parsed.filter((p): p is PendingPin => typeof p?.ref === "string" && typeof p?.from === "string");
    } catch { /* a broken list owes nothing */ }
    out.set(r.line, { line: r.line, followed: r.followed, previous: r.previous, pending });
  }
  return out;
}

/**
 * Every saved model choice that may follow. Archived chats and done or
 * archived cards are left out: they never run again as they are.
 */
export function collectPins(db: Database, inFlightSessionKeys: ReadonlySet<string>): Pin[] {
  const pins: Pin[] = [];
  const push = (pin: Omit<Pin, "ref">) => {
    if (!pin.value || !pin.value.trim()) return;
    pins.push({ ...pin, ref: [pin.table, pin.key, pin.field].filter(Boolean).join(":") });
  };

  const settings = db.query("SELECT claude_model, codex_model FROM app_settings WHERE id = 1").get() as { claude_model: string | null; codex_model: string | null } | null;
  if (settings?.claude_model) push({ table: "app_settings", key: "claude_model", value: settings.claude_model, runtime: "any" });
  if (settings?.codex_model) push({ table: "app_settings", key: "codex_model", value: settings.codex_model, runtime: "codex" });

  const busyTopics = new Set(
    (db.query("SELECT DISTINCT assigned_topic_id AS id FROM tasks WHERE status = 'in_progress' AND archived = 0 AND assigned_topic_id IS NOT NULL").all() as Array<{ id: string }>).map((r) => r.id),
  );
  const topics = db.query("SELECT id, model, provider, session_key FROM topics WHERE archived = 0 AND model IS NOT NULL AND model != ''").all() as Array<{ id: string; model: string; provider: string | null; session_key: string }>;
  for (const t of topics) {
    const prefixRuntime = runtimeOfPrefix(splitPin(t.model).prefix);
    const runtime: PinRuntime = prefixRuntime !== "any" ? prefixRuntime
      : t.provider === "claude-code" ? "cli" : t.provider === "topics" ? "native" : t.provider === "codex" ? "codex" : "any";
    const busy = inFlightSessionKeys.has(t.session_key) ? "turn_in_flight" as const : busyTopics.has(t.id) ? "card_in_progress" as const : undefined;
    push({ table: "topics", key: t.id, value: t.model, runtime, busy });
  }

  const tasks = db.query("SELECT id, model, status FROM tasks WHERE archived = 0 AND status != 'done' AND model IS NOT NULL AND model != ''").all() as Array<{ id: string; model: string; status: string }>;
  for (const t of tasks) {
    push({ table: "tasks", key: t.id, value: t.model, runtime: runtimeOfPrefix(splitPin(t.model).prefix), busy: t.status === "in_progress" ? "card_in_progress" : undefined });
  }

  for (const b of db.query("SELECT project_id, dispatch_model FROM board_settings WHERE dispatch_model IS NOT NULL AND dispatch_model != ''").all() as Array<{ project_id: string; dispatch_model: string }>) {
    push({ table: "board_settings", key: b.project_id, value: b.dispatch_model, runtime: runtimeOfPrefix(splitPin(b.dispatch_model).prefix) });
  }
  for (const a of db.query("SELECT id, model_preference FROM agent_profiles WHERE model_preference IS NOT NULL AND model_preference != ''").all() as Array<{ id: string; model_preference: string }>) {
    push({ table: "agent_profiles", key: a.id, value: a.model_preference, runtime: runtimeOfPrefix(splitPin(a.model_preference).prefix) });
  }
  for (const r of db.query("SELECT scope, reviewer_models FROM board_workflow_rules WHERE reviewer_models IS NOT NULL AND reviewer_models != ''").all() as Array<{ scope: string; reviewer_models: string }>) {
    let parsed: unknown;
    try { parsed = JSON.parse(r.reviewer_models); } catch { continue; }
    if (!parsed || typeof parsed !== "object") continue;
    for (const [field, value] of Object.entries(parsed as Record<string, unknown>)) {
      // The reviewers run on the native engine or the CLI: a choice for either.
      if (typeof value === "string") push({ table: "board_workflow_rules", key: r.scope, field, value, runtime: runtimeOfPrefix(splitPin(value).prefix) });
    }
  }
  const readable = db.query("SELECT model FROM readable_view_settings WHERE id = 1").get() as { model: string } | null;
  if (readable?.model) push({ table: "readable_view_settings", key: "1", value: readable.model, runtime: runtimeOfPrefix(splitPin(readable.model).prefix) });
  return pins;
}

// ── Writing ─────────────────────────────────────────────────────────────────

export type MoveCounts = Partial<Record<PinTable, number>>;

export interface AppliedMove {
  ref: string;
  from: string;
  to: string;
}

/**
 * One transaction: the moves (compare-and-set: a choice changed since it was
 * read is left alone), the state of every line, one audit row in
 * `activity_log` with every from/to so it can be undone. `updated_at` of the
 * moved rows is not touched: a model that follows is not an edit by anyone.
 */
export function applyFollow(db: Database, steps: readonly FollowStep[], plan: MovePlan, nowIso: string): { counts: MoveCounts; applied: AppliedMove[] } {
  const counts: MoveCounts = {};
  const applied: AppliedMove[] = [];
  const write = db.transaction(() => {
    for (const { pin, to } of plan.moves) {
      const next = movedValue(pin.value, to);
      if (moveOne(db, pin, next)) {
        counts[pin.table] = (counts[pin.table] ?? 0) + 1;
        applied.push({ ref: pin.ref, from: pin.value, to: next });
      }
    }
    const upsert = db.prepare(
      `INSERT INTO model_follow_state (line, followed, previous, pending, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(line) DO UPDATE SET followed = excluded.followed, previous = excluded.previous, pending = excluded.pending, updated_at = excluded.updated_at`,
    );
    for (const step of steps) {
      upsert.run(step.line, step.to, step.from[0] ?? null, JSON.stringify(plan.deferred.get(step.line) ?? []), nowIso);
    }
    if (applied.length > 0) {
      db.run(
        `INSERT INTO activity_log (id, timestamp, category, level, title, detail, metadata) VALUES (?, ?, 'models', 'info', ?, ?, ?)`,
        [crypto.randomUUID(), nowIso, "saved model choices followed the successor model", describeCounts(counts), JSON.stringify({ moves: applied })],
      );
    }
  });
  write();
  return { counts, applied };
}

const COLUMN: Record<Exclude<PinTable, "board_workflow_rules" | "app_settings">, { col: string; key: string }> = {
  topics: { col: "model", key: "id" },
  tasks: { col: "model", key: "id" },
  board_settings: { col: "dispatch_model", key: "project_id" },
  agent_profiles: { col: "model_preference", key: "id" },
  readable_view_settings: { col: "model", key: "id" },
};

function moveOne(db: Database, pin: Pin, next: string): boolean {
  if (pin.table === "board_workflow_rules") {
    const row = db.query("SELECT reviewer_models FROM board_workflow_rules WHERE scope = ?").get(pin.key) as { reviewer_models: string | null } | null;
    let models: Record<string, unknown>;
    try { models = JSON.parse(row?.reviewer_models ?? "") as Record<string, unknown>; } catch { return false; }
    if (!models || models[pin.field!] !== pin.value) return false;
    models[pin.field!] = next;
    return db.run("UPDATE board_workflow_rules SET reviewer_models = ? WHERE scope = ?", [JSON.stringify(models), pin.key]).changes > 0;
  }
  if (pin.table === "app_settings") {
    // The key is the column itself (`claude_model`, `codex_model`): an allowlist, never a name read from a row.
    const col = pin.key === "codex_model" ? "codex_model" : "claude_model";
    return db.run(`UPDATE app_settings SET ${col} = ? WHERE id = 1 AND ${col} = ?`, [next, pin.value]).changes > 0;
  }
  const { col, key } = COLUMN[pin.table];
  return db.run(`UPDATE ${pin.table} SET ${col} = ? WHERE ${key} = ? AND ${col} = ?`, [next, pin.key, pin.value]).changes > 0;
}

export function describeCounts(counts: MoveCounts): string {
  const parts = Object.entries(counts).map(([t, n]) => `${t} ${n}`);
  return parts.length ? parts.join(", ") : "nothing";
}

// ── One check ───────────────────────────────────────────────────────────────

export interface FollowDeps {
  db: Database;
  now: () => number;
  /** `/v1/models`, already fetched; empty when unknown (offline, no token). */
  liveRows: () => Promise<readonly LiveRow[]>;
  /** The installed Claude Code's catalog, given the live ids (`discoverClaudeModels`). */
  cliModels: (liveIds: readonly string[]) => Promise<readonly string[]>;
  codexModels: () => readonly CodexRow[];
  inFlightSessionKeys: () => Iterable<string>;
  /** HTTP status of a 1-token request on the model (`probeModel`). */
  probe: (model: string) => Promise<number>;
  log?: (line: string) => void;
}

export interface FollowResult {
  counts: MoveCounts;
  applied: AppliedMove[];
  /** Lines whose new model did not answer 200: nothing moved for them, next check retries. */
  refused: Array<{ line: string; model: string; status: number }>;
}

/**
 * One check. A Claude line whose choices would move is probed first: not 200
 * and that line moves nothing and records nothing, so the next check retries.
 * A line with nothing to move only records its state (no request is spent).
 */
export async function runModelFollow(deps: FollowDeps): Promise<FollowResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const rows = await deps.liveRows();
  const cli = new Set(await deps.cliModels(rows.map((r) => r.id)));
  const states = readFollowStates(deps.db);
  const now = deps.now();
  const steps = [...planClaude(rows, states, now), ...planCodex(deps.codexModels(), states)];
  if (steps.length === 0) return { counts: {}, applied: [], refused: [] };

  const pins = collectPins(deps.db, new Set(deps.inFlightSessionKeys()));
  const cliHas = (id: string) => cli.has(id);
  const first = planMoves(steps, pins, cliHas);

  const refused: FollowResult["refused"] = [];
  const kept: FollowStep[] = [];
  for (const step of steps) {
    const moving = first.moves.some((m) => m.line === step.line);
    if (step.vendor === "claude" && moving) {
      const status = await deps.probe(step.to);
      if (status !== 200) {
        refused.push({ line: step.line, model: step.to, status });
        log(`[model-follow] ${step.to} answered ${status || "nothing"} on this account: ${step.line} keeps its choices, retried at the next check`);
        continue;
      }
    }
    kept.push(step);
  }
  const plan = kept.length === steps.length ? first : planMoves(kept, pins, cliHas);
  const { counts, applied } = applyFollow(deps.db, kept, plan, new Date(now).toISOString());
  if (applied.length > 0) {
    const lines = [...new Set(applied.map((a) => `${splitPin(a.from).bare} -> ${splitPin(a.to).bare}`))].join(", ");
    log(`[model-follow] ${lines}: moved ${describeCounts(counts)}`);
  }
  return { counts, applied, refused };
}
