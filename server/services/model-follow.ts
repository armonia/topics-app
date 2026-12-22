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
 *   as `pending` and move at a later check;
 * - a chat or card hidden at the follow (archived, done) and visible again
 *   later still owes the move when it is older than the follow, sits on the
 *   version the line followed from, and was never moved: the follow never saw
 *   it ({@link unseenChoices}). One that was moved and is back on the old
 *   version was set back by a person and stays.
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
  /** When the line followed `followed` (ISO). Null on a row written before it was recorded. */
  followedAt: string | null;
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
  /** Choices that share one verdict (a card, its chat, its blocker's chat, its fallback row). Absent = its own. */
  group?: string;
  /**
   * Creation time (ISO) of the chat or card that holds the choice: only those can
   * be hidden at a follow and visible later. Absent on settings, always visible.
   */
  createdAt?: string;
}

export type PinTable =
  | "app_settings"
  | "topics"
  | "tasks"
  | "board_settings"
  | "agent_profiles"
  | "board_workflow_rules"
  | "readable_view_settings"
  | "task_fallback_moves";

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
export function planMoves(
  steps: readonly FollowStep[],
  pins: readonly Pin[],
  cliHas: (id: string) => boolean,
  refusedLines: ReadonlySet<string> = new Set(),
): MovePlan {
  // First every choice each line would move, and whether it may move now.
  const candidates: Array<{ pin: Pin; step: FollowStep; from: string; blocked: boolean }> = [];
  const taken = new Set<string>();
  for (const step of steps) {
    const owed = new Map(step.pending.map((p) => [p.ref, p.from]));
    for (const pin of pins) {
      if (taken.has(pin.ref)) continue;
      const { bare } = splitPin(pin.value);
      const from = step.from.find((f) => sameVersion(step.vendor, bare, f))
        ?? (owed.has(pin.ref) && sameVersion(step.vendor, bare, owed.get(pin.ref)!) ? owed.get(pin.ref)! : undefined);
      if (from === undefined) continue;
      if (step.vendor === "codex" ? pin.runtime === "cli" || pin.runtime === "native" : pin.runtime === "codex") continue;
      taken.add(pin.ref);
      const cliBlocked = step.vendor === "claude" && pin.runtime !== "native" && !cliHas(step.to);
      candidates.push({ pin, step, from, blocked: Boolean(pin.busy) || cliBlocked || refusedLines.has(step.line) });
    }
  }
  // Then one verdict per group: a card and the chats it runs in move together
  // or wait together, or the card would say 5.6 and resume its chat on 5.5
  // (and `taskModelMatchesSession` parks a card whose chat disagrees).
  const blockedGroups = new Set(candidates.filter((c) => c.blocked).map((c) => c.pin.group ?? c.pin.ref));
  const moves: Move[] = [];
  const deferred = new Map<string, PendingPin[]>(steps.filter((s) => !refusedLines.has(s.line)).map((s) => [s.line, []]));
  for (const c of candidates) {
    // A refused line records nothing: its choices are found again at the next check.
    if (refusedLines.has(c.step.line)) continue;
    if (blockedGroups.has(c.pin.group ?? c.pin.ref)) deferred.get(c.step.line)!.push({ ref: c.pin.ref, from: c.from });
    else moves.push({ pin: c.pin, line: c.step.line, to: c.step.to });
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
  const rows = db.query("SELECT line, followed, previous, pending, followed_at FROM model_follow_state").all() as Array<{ line: string; followed: string; previous: string | null; pending: string; followed_at: string | null }>;
  const out = new Map<string, FollowStateRow>();
  for (const r of rows) {
    let pending: PendingPin[] = [];
    try {
      const parsed = JSON.parse(r.pending) as unknown;
      if (Array.isArray(parsed)) pending = parsed.filter((p): p is PendingPin => typeof p?.ref === "string" && typeof p?.from === "string");
    } catch { /* a broken list owes nothing */ }
    out.set(r.line, { line: r.line, followed: r.followed, previous: r.previous, pending, followedAt: r.followed_at });
  }
  return out;
}

/** The choices each line has moved: `line -> refs` (`model_follow_moves`). */
export function readMovedRefs(db: Database): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of db.query("SELECT DISTINCT line, ref FROM model_follow_moves").all() as Array<{ line: string; ref: string }>) {
    const set = out.get(r.line) ?? new Set<string>();
    set.add(r.ref);
    out.set(r.line, set);
  }
  return out;
}

/**
 * The choices a follow never saw. `collectPins` reads only what may run now, so
 * a chat archived (or a card done or archived) at the follow kept the old
 * version, and once reopened it looked like a deliberate pick. Per line, a
 * visible chat or card is owed the move when it sits on the version the line
 * followed from, was created before the follow, has no move row for the line
 * and is not already pending. A move row means the follow did move it and a
 * person set it back: that choice stays. Known blind spot, accepted: a chat
 * that was on ANOTHER version at the follow and is set to the old one by hand
 * later is read as unseen too (telling them apart needs its message history).
 */
export function unseenChoices(
  states: ReadonlyMap<string, FollowStateRow>,
  pins: readonly Pin[],
  moved: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, PendingPin[]> {
  const out = new Map<string, PendingPin[]>();
  for (const st of states.values()) {
    if (!st.previous || !st.followedAt) continue;
    const vendor: FollowStep["vendor"] = st.line.startsWith("codex:") ? "codex" : "claude";
    const done = moved.get(st.line);
    const owed = new Set(st.pending.map((p) => p.ref));
    const found: PendingPin[] = [];
    for (const pin of pins) {
      if (!pin.createdAt || pin.createdAt >= st.followedAt) continue;
      if (done?.has(pin.ref) || owed.has(pin.ref)) continue;
      if (!sameVersion(vendor, splitPin(pin.value).bare, st.previous)) continue;
      found.push({ ref: pin.ref, from: st.previous });
    }
    if (found.length > 0) out.set(st.line, found);
  }
  return out;
}

/**
 * Every saved model choice that may follow. Archived chats and done or
 * archived cards are left out: they never run again as they are (once one is
 * visible again, {@link unseenChoices} catches it up).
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

  // The chats an open card runs in: its own (archived like every card chat),
  // and its blocker's when it reuses that context, done blocker included.
  const cardsOfTopic = new Map<string, Array<{ task: string; status: string }>>();
  const link = (topic: string, task: string, status: string) => {
    const list = cardsOfTopic.get(topic) ?? [];
    list.push({ task, status });
    cardsOfTopic.set(topic, list);
  };
  for (const r of db.query("SELECT id, status, assigned_topic_id AS topic FROM tasks WHERE archived = 0 AND status != 'done' AND assigned_topic_id IS NOT NULL").all() as Array<{ id: string; status: string; topic: string }>) link(r.topic, r.id, r.status);
  for (const r of db.query(
    `SELECT t.id, t.status, b.assigned_topic_id AS topic FROM tasks t JOIN tasks b ON b.id = t.blocked_by_task_id
      WHERE t.archived = 0 AND t.status != 'done' AND t.reuse_blocker_context = 1 AND b.assigned_topic_id IS NOT NULL`,
  ).all() as Array<{ id: string; status: string; topic: string }>) link(r.topic, r.id, r.status);

  const groups = new UnionFind();
  const topics = db.query("SELECT id, model, provider, session_key, archived, created_at FROM topics WHERE model IS NOT NULL AND model != ''").all() as Array<{ id: string; model: string; provider: string | null; session_key: string; archived: number; created_at: string }>;
  for (const t of topics) {
    const cards = cardsOfTopic.get(t.id) ?? [];
    // An archived chat counts only as the chat of an open card.
    if (t.archived && cards.length === 0) continue;
    const prefixRuntime = runtimeOfPrefix(splitPin(t.model).prefix);
    const runtime: PinRuntime = prefixRuntime !== "any" ? prefixRuntime
      : t.provider === "claude-code" ? "cli" : t.provider === "topics" ? "native" : t.provider === "codex" ? "codex" : "any";
    const busy = inFlightSessionKeys.has(t.session_key) ? "turn_in_flight" as const
      : cards.some((c) => c.status === "in_progress") ? "card_in_progress" as const : undefined;
    for (const c of cards) groups.union(`topics:${t.id}`, `card:${c.task}`);
    push({ table: "topics", key: t.id, value: t.model, runtime, busy, createdAt: t.created_at });
  }

  const tasks = db.query("SELECT id, model, status, created_at FROM tasks WHERE archived = 0 AND status != 'done' AND model IS NOT NULL AND model != ''").all() as Array<{ id: string; model: string; status: string; created_at: string }>;
  for (const t of tasks) {
    groups.union(`tasks:${t.id}`, `card:${t.id}`);
    push({ table: "tasks", key: t.id, value: t.model, runtime: runtimeOfPrefix(splitPin(t.model).prefix), busy: t.status === "in_progress" ? "card_in_progress" : undefined, createdAt: t.created_at });
  }
  // The way back of a fallback move (`task-dispatcher-fallback.ts`): both ends are saved choices of the card.
  for (const f of db.query(
    `SELECT f.task_id, f.from_model, f.to_model, t.status, t.created_at FROM task_fallback_moves f JOIN tasks t ON t.id = f.task_id
      WHERE t.archived = 0 AND t.status != 'done'`,
  ).all() as Array<{ task_id: string; from_model: string | null; to_model: string; status: string; created_at: string }>) {
    const busy = f.status === "in_progress" ? "card_in_progress" as const : undefined;
    for (const [field, value] of [["from_model", f.from_model], ["to_model", f.to_model]] as const) {
      if (!value) continue;
      groups.union(`task_fallback_moves:${f.task_id}:${field}`, `card:${f.task_id}`);
      push({ table: "task_fallback_moves", key: f.task_id, field, value, runtime: runtimeOfPrefix(splitPin(value).prefix), busy, createdAt: f.created_at });
    }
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
  return pins.map((pin) => ({ ...pin, group: groups.find(pin.ref) }));
}

/** Disjoint sets over string keys: which choices share one verdict. */
class UnionFind {
  private readonly parent = new Map<string, string>();
  find(key: string): string {
    let root = key;
    while (this.parent.has(root) && this.parent.get(root) !== root) root = this.parent.get(root)!;
    if (key !== root) this.parent.set(key, root);
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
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
 * read is left alone), one `model_follow_moves` row per moved choice (its
 * from/to, so it can be undone), the state of every line, and a summary with
 * the counts in `activity_log`, which is capped and drops old rows. `updated_at` of the
 * moved rows is not touched: a model that follows is not an edit by anyone.
 */
export function applyFollow(db: Database, steps: readonly FollowStep[], plan: MovePlan, nowIso: string): { counts: MoveCounts; applied: AppliedMove[] } {
  const counts: MoveCounts = {};
  const applied: AppliedMove[] = [];
  const write = db.transaction(() => {
    const record = db.prepare("INSERT INTO model_follow_moves (line, ref, from_value, to_value, moved_at) VALUES (?, ?, ?, ?, ?)");
    for (const { pin, line, to } of plan.moves) {
      const next = movedValue(pin.value, to);
      if (moveOne(db, pin, next)) {
        counts[pin.table] = (counts[pin.table] ?? 0) + 1;
        applied.push({ ref: pin.ref, from: pin.value, to: next });
        record.run(line, pin.ref, pin.value, next, nowIso);
      }
    }
    // A step that keeps the followed version (it only settles owed choices) keeps
    // `previous` and `followed_at`: both say what that follow was, and the
    // catch-up of unseen choices reads them.
    const upsert = db.prepare(
      `INSERT INTO model_follow_state (line, followed, previous, pending, updated_at, followed_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(line) DO UPDATE SET
         previous = CASE WHEN model_follow_state.followed = excluded.followed THEN COALESCE(model_follow_state.previous, excluded.previous) ELSE excluded.previous END,
         followed_at = CASE WHEN model_follow_state.followed = excluded.followed THEN COALESCE(model_follow_state.followed_at, excluded.followed_at) ELSE excluded.followed_at END,
         followed = excluded.followed, pending = excluded.pending, updated_at = excluded.updated_at`,
    );
    for (const step of steps) {
      upsert.run(step.line, step.to, step.from[0] ?? null, JSON.stringify(plan.deferred.get(step.line) ?? []), nowIso, nowIso);
    }
    if (applied.length > 0) {
      db.run(
        `INSERT INTO activity_log (id, timestamp, category, level, title, detail, metadata) VALUES (?, ?, 'models', 'info', ?, ?, ?)`,
        [crypto.randomUUID(), nowIso, "saved model choices followed the successor model", describeCounts(counts), JSON.stringify({ counts })],
      );
    }
  });
  write();
  return { counts, applied };
}

const COLUMN: Record<Exclude<PinTable, "board_workflow_rules" | "app_settings" | "task_fallback_moves">, { col: string; key: string }> = {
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
  if (pin.table === "task_fallback_moves") {
    // The field is one of two literal columns, never a name read from a row.
    const col = pin.field === "from_model" ? "from_model" : "to_model";
    return db.run(`UPDATE task_fallback_moves SET ${col} = ? WHERE task_id = ? AND ${col} = ?`, [next, pin.key, pin.value]).changes > 0;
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
  const codex = deps.codexModels();
  let steps = [...planClaude(rows, states, now), ...planCodex(codex, states)];
  const mayCatchUp = [...states.values()].some((st) => st.previous && st.followedAt);
  if (steps.length === 0 && !mayCatchUp) return { counts: {}, applied: [], refused: [] };

  const pins = collectPins(deps.db, new Set(deps.inFlightSessionKeys()));
  // Choices hidden at an earlier follow and visible now are owed like pending
  // ones. Not on a line that gains a release in this same check: its old
  // version is then two releases back, an older choice like any other.
  const newRelease = new Set(steps.filter((s) => s.from.length > 0).map((s) => s.line));
  const unseen = unseenChoices(states, pins, readMovedRefs(deps.db));
  for (const line of newRelease) unseen.delete(line);
  if (unseen.size > 0) {
    for (const [line, found] of unseen) {
      const st = states.get(line)!;
      st.pending = [...st.pending, ...found];
    }
    steps = [...planClaude(rows, states, now), ...planCodex(codex, states)];
  }
  if (steps.length === 0) return { counts: {}, applied: [], refused: [] };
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
  // A refused line still counts for the groups: a card whose chat could not move keeps its model too.
  const refusedLines = new Set(refused.map((r) => r.line));
  const plan = refusedLines.size === 0 ? first : planMoves(steps, pins, cliHas, refusedLines);
  const { counts, applied } = applyFollow(deps.db, kept, plan, new Date(now).toISOString());
  if (applied.length > 0) {
    const lines = [...new Set(applied.map((a) => `${splitPin(a.from).bare} -> ${splitPin(a.to).bare}`))].join(", ");
    log(`[model-follow] ${lines}: moved ${describeCounts(counts)}`);
  }
  return { counts, applied, refused };
}
