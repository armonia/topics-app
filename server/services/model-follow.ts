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
 * - archived chats follow like visible ones (channel chats keep answering while
 *   archived, and a chat reopened weeks later should not wake up on an old
 *   model), quietly: no frame, no updated_at. Only the chat of a closed card
 *   (done or archived) waits for its card, so the two never disagree;
 * - a choice a follow never saw (the chat of a closed card, a closed card,
 *   anything an earlier version of this rule skipped), any number of releases
 *   on, still owes the move to the newest ({@link unseenChoices}). One moved
 *   from that version and back on it was set back by a person and stays;
 * - a scheduled job's fixed model is a saved choice too.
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

/** A version a line followed away from, and when (ISO). */
export interface FollowedFrom {
  from: string;
  at: string;
}

export interface FollowStateRow {
  line: string;
  followed: string;
  pending: PendingPin[];
  /** Every version the line followed away from, oldest first, one entry per version. */
  history: FollowedFrom[];
}

/** What one line does this check. */
export interface FollowStep {
  line: string;
  vendor: "claude" | "codex";
  to: string;
  /** Choices equal to one of these move (the previous newest). */
  from: string[];
  /** Choices skipped at an earlier check, or never seen, that still owe the move. */
  pending: PendingPin[];
  /** The history to record when this step is written. */
  history: FollowedFrom[];
}

/** The history plus `from`, left at `at`; a version already left keeps its first time. */
function leaving(history: readonly FollowedFrom[], from: string, at: string): FollowedFrom[] {
  return history.some((h) => h.from === from) ? [...history] : [...history, { from, at }];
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
   * Creation time (ISO) of the chat, card or job that holds the choice: one
   * created after a line left a version and set to it is a deliberate pick.
   * Absent on settings, which always follow.
   */
  createdAt?: string;
  /** For a chat: how the wiring tells its session. An archived chat gets no frame. */
  chat?: FollowedChat;
}

export interface FollowedChat {
  sessionKey: string;
  provider: string | null;
  archived: boolean;
}

export type PinTable =
  | "app_settings"
  | "topics"
  | "tasks"
  | "board_settings"
  | "agent_profiles"
  | "board_workflow_rules"
  | "readable_view_settings"
  | "task_fallback_moves"
  | "scheduled_jobs";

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
  const at = new Date(now).toISOString();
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
      const from = fresh && predecessor ? [predecessor.id] : [];
      steps.push({ line, vendor: "claude", to: newest.id, from, pending: [], history: from.length ? [{ from: from[0]!, at }] : [] });
      continue;
    }
    const followedRank = parseClaudeModelId(st.followed)?.rank ?? -1;
    if (followedRank < rank) steps.push({ line, vendor: "claude", to: newest.id, from: [st.followed], pending: st.pending, history: leaving(st.history, st.followed, at) });
    else if (st.pending.length > 0) steps.push({ line, vendor: "claude", to: st.followed, from: [], pending: st.pending, history: st.history });
  }
  return steps;
}

/**
 * The Codex lines that move this check: only a model that declares
 * `upgrade.model`, and only to a target the same catalog lists.
 */
export function planCodex(models: readonly CodexRow[], states: ReadonlyMap<string, FollowStateRow>, now: number): FollowStep[] {
  const at = new Date(now).toISOString();
  const listed = new Set(models.filter((m) => m.listed !== false).map((m) => m.slug));
  const steps: FollowStep[] = [];
  for (const m of models) {
    if (!m.replacement || !listed.has(m.replacement) || m.replacement === m.slug) continue;
    const line = `codex:${m.slug}`;
    const st = states.get(line);
    if (!st || st.followed !== m.replacement) steps.push({ line, vendor: "codex", to: m.replacement, from: [m.slug], pending: st?.pending ?? [], history: leaving(st?.history ?? [], m.slug, at) });
    else if (st.pending.length > 0) steps.push({ line, vendor: "codex", to: st.followed, from: [], pending: st.pending, history: st.history });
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
  const rows = db.query("SELECT line, followed, pending, history FROM model_follow_state").all() as Array<{ line: string; followed: string; pending: string; history: string }>;
  const out = new Map<string, FollowStateRow>();
  for (const r of rows) {
    const pending = jsonList(r.pending).filter((p): p is PendingPin => typeof (p as PendingPin | null)?.ref === "string" && typeof (p as PendingPin).from === "string");
    const history = jsonList(r.history).filter((h): h is FollowedFrom => typeof (h as FollowedFrom | null)?.from === "string" && typeof (h as FollowedFrom).at === "string");
    out.set(r.line, { line: r.line, followed: r.followed, pending, history });
  }
  return out;
}

/** A JSON array column; a broken one reads as empty (it owes nothing). */
function jsonList(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/** The versions each choice was moved away from, per line: `line -> ref -> bare from ids` (`model_follow_moves`). */
export function readMovedFrom(db: Database): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const r of db.query("SELECT line, ref, from_value FROM model_follow_moves").all() as Array<{ line: string; ref: string; from_value: string }>) {
    const refs = out.get(r.line) ?? new Map<string, string[]>();
    refs.set(r.ref, [...(refs.get(r.ref) ?? []), splitPin(r.from_value).bare]);
    out.set(r.line, refs);
  }
  return out;
}

/**
 * The choices a follow never saw: the chat of a closed card or a closed card,
 * which `collectPins` leaves out until the card reopens, and the archived chats
 * an earlier version of this rule skipped. Per line and per version V the line
 * followed away from, a collected choice on V is owed the move to the line's
 * current version when it was created before the line left V and has no move
 * row from V. A move row from V with the choice back on
 * V means a person set it back: it stays. A version the line never left
 * (an older pick) is never matched. Known blind spot, accepted: a chat that
 * was on another version when the line left V and is set to V by hand later
 * is read as unseen (telling them apart needs its message history).
 */
export function unseenChoices(
  states: ReadonlyMap<string, FollowStateRow>,
  pins: readonly Pin[],
  movedFrom: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
): Map<string, PendingPin[]> {
  const out = new Map<string, PendingPin[]>();
  for (const st of states.values()) {
    if (st.history.length === 0) continue;
    const vendor: FollowStep["vendor"] = st.line.startsWith("codex:") ? "codex" : "claude";
    const moves = movedFrom.get(st.line);
    const owed = new Set(st.pending.map((p) => p.ref));
    const found: PendingPin[] = [];
    for (const pin of pins) {
      if (!pin.createdAt || owed.has(pin.ref)) continue;
      const bare = splitPin(pin.value).bare;
      const left = st.history.find((h) => sameVersion(vendor, bare, h.from));
      if (!left || pin.createdAt >= left.at) continue;
      if ((moves?.get(pin.ref) ?? []).some((f) => sameVersion(vendor, f, left.from))) continue;
      found.push({ ref: pin.ref, from: left.from });
    }
    if (found.length > 0) out.set(st.line, found);
  }
  return out;
}

/**
 * Every saved model choice that may follow, archived chats included. Done or
 * archived cards are left out (a closed card never runs as it is), and so is an
 * archived chat that only a closed card runs in: card and chat must agree when
 * the card reopens, and {@link unseenChoices} then moves them together.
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
  const closedCardChats = new Set((db.query("SELECT DISTINCT assigned_topic_id AS topic FROM tasks WHERE (archived = 1 OR status = 'done') AND assigned_topic_id IS NOT NULL").all() as Array<{ topic: string }>).map((r) => r.topic));
  for (const r of db.query(
    `SELECT t.id, t.status, b.assigned_topic_id AS topic FROM tasks t JOIN tasks b ON b.id = t.blocked_by_task_id
      WHERE t.archived = 0 AND t.status != 'done' AND t.reuse_blocker_context = 1 AND b.assigned_topic_id IS NOT NULL`,
  ).all() as Array<{ id: string; status: string; topic: string }>) link(r.topic, r.id, r.status);

  const groups = new UnionFind();
  const topics = db.query("SELECT id, model, provider, session_key, archived, created_at FROM topics WHERE model IS NOT NULL AND model != ''").all() as Array<{ id: string; model: string; provider: string | null; session_key: string; archived: number; created_at: string }>;
  for (const t of topics) {
    const cards = cardsOfTopic.get(t.id) ?? [];
    // An archived chat that only a closed card runs in waits for that card.
    if (t.archived && cards.length === 0 && closedCardChats.has(t.id)) continue;
    const prefixRuntime = runtimeOfPrefix(splitPin(t.model).prefix);
    const runtime: PinRuntime = prefixRuntime !== "any" ? prefixRuntime
      : t.provider === "claude-code" ? "cli" : t.provider === "topics" ? "native" : t.provider === "codex" ? "codex" : "any";
    const busy = inFlightSessionKeys.has(t.session_key) ? "turn_in_flight" as const
      : cards.some((c) => c.status === "in_progress") ? "card_in_progress" as const : undefined;
    for (const c of cards) groups.union(`topics:${t.id}`, `card:${c.task}`);
    push({ table: "topics", key: t.id, value: t.model, runtime, busy, createdAt: t.created_at, chat: { sessionKey: t.session_key, provider: t.provider, archived: Boolean(t.archived) } });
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
  // A scheduled agent or card job may fix the model of every run (`AgentJobAction.model`, `CardJobAction.model`).
  for (const j of db.query(
    `SELECT id, json_extract(action_json, '$.model') AS model, created_at FROM scheduled_jobs
      WHERE deleted_at IS NULL AND json_extract(action_json, '$.kind') IN ('agent', 'card') AND json_type(action_json, '$.model') = 'text'`,
  ).all() as Array<{ id: string; model: string; created_at: string }>) {
    push({ table: "scheduled_jobs", key: j.id, field: "model", value: j.model, runtime: runtimeOfPrefix(splitPin(j.model).prefix), createdAt: j.created_at });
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
  /** Set on a chat: the wiring sends no frame for an archived one. */
  chat?: FollowedChat;
}

/**
 * Moves written per transaction. Measured on a copy of the live database
 * (2.8 GB, 11,226 archived chats owed at once, 22/12/2026): every move in one
 * transaction holds the write lock about 1.4 s; lots of 400 held it 261 ms at
 * most, under the 500 ms a chat turn may wait for its own write.
 */
export const LOT_SIZE = 400;

/** The moves cut in lots of about `size`, a group (a card and its chats) never split. */
export function lotsOf(moves: readonly Move[], size: number): Move[][] {
  const byGroup = new Map<string, Move[]>();
  for (const m of moves) {
    const key = m.pin.group ?? m.pin.ref;
    byGroup.set(key, [...(byGroup.get(key) ?? []), m]);
  }
  const lots: Move[][] = [];
  let lot: Move[] = [];
  for (const group of byGroup.values()) {
    if (lot.length > 0 && lot.length + group.length > size) { lots.push(lot); lot = []; }
    lot.push(...group);
  }
  if (lot.length > 0) lots.push(lot);
  return lots;
}

/**
 * The moves in lots, one transaction each: a choice and its `model_follow_moves`
 * row (its from/to, so it can be undone) land together, and so does a group.
 * Every move is a compare-and-set: a choice changed since it was read is left
 * alone. The last lot also writes the state of every line and one summary row
 * with the counts in `activity_log` (capped, drops old rows); a check cut
 * between lots leaves its state unwritten and the next one redoes the rest.
 * `updated_at` of the moved rows is not touched: a model that follows is not
 * an edit by anyone, and an archived chat keeps its place in the list.
 */
export async function applyFollow(
  db: Database,
  steps: readonly FollowStep[],
  plan: MovePlan,
  nowIso: string,
  between: () => Promise<void> = () => new Promise((r) => setTimeout(r, 0)),
): Promise<{ counts: MoveCounts; applied: AppliedMove[] }> {
  const counts: MoveCounts = {};
  const applied: AppliedMove[] = [];
  const record = db.prepare("INSERT INTO model_follow_moves (line, ref, from_value, to_value, moved_at) VALUES (?, ?, ?, ?, ?)");
  const writeLot = (lot: readonly Move[]) => {
    for (const { pin, line, to } of lot) {
      const next = movedValue(pin.value, to);
      if (moveOne(db, pin, next)) {
        counts[pin.table] = (counts[pin.table] ?? 0) + 1;
        applied.push({ ref: pin.ref, from: pin.value, to: next, ...(pin.chat ? { chat: pin.chat } : {}) });
        record.run(line, pin.ref, pin.value, next, nowIso);
      }
    }
  };
  const lots = lotsOf(plan.moves, LOT_SIZE);
  for (const lot of lots.slice(0, -1)) {
    db.transaction(writeLot)(lot);
    // Other writers (a chat turn, the board) get the lock between lots.
    await between();
  }
  db.transaction(() => {
    writeLot(lots.at(-1) ?? []);
    const upsert = db.prepare(
      `INSERT INTO model_follow_state (line, followed, pending, history, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(line) DO UPDATE SET followed = excluded.followed, pending = excluded.pending, history = excluded.history, updated_at = excluded.updated_at`,
    );
    for (const step of steps) {
      upsert.run(step.line, step.to, JSON.stringify(plan.deferred.get(step.line) ?? []), JSON.stringify(step.history), nowIso);
    }
    if (applied.length > 0) {
      db.run(
        `INSERT INTO activity_log (id, timestamp, category, level, title, detail, metadata) VALUES (?, ?, 'models', 'info', ?, ?, ?)`,
        [crypto.randomUUID(), nowIso, "saved model choices followed the successor model", describeCounts(counts), JSON.stringify({ counts })],
      );
    }
  })();
  return { counts, applied };
}

const COLUMN: Record<Exclude<PinTable, "board_workflow_rules" | "app_settings" | "task_fallback_moves" | "scheduled_jobs">, { col: string; key: string }> = {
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
  if (pin.table === "scheduled_jobs") {
    const row = db.query("SELECT action_json FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL").get(pin.key) as { action_json: string } | null;
    let action: Record<string, unknown>;
    try { action = JSON.parse(row?.action_json ?? "") as Record<string, unknown>; } catch { return false; }
    if (!action || action.model !== pin.value) return false;
    action.model = next;
    return db.run("UPDATE scheduled_jobs SET action_json = ? WHERE id = ?", [JSON.stringify(action), pin.key]).changes > 0;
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
  let steps = [...planClaude(rows, states, now), ...planCodex(codex, states, now)];
  const mayCatchUp = [...states.values()].some((st) => st.history.length > 0);
  if (steps.length === 0 && !mayCatchUp) return { counts: {}, applied: [], refused: [] };

  const pins = collectPins(deps.db, new Set(deps.inFlightSessionKeys()));
  // Choices hidden at an earlier follow and visible now are owed like pending
  // ones, and go to the newest: in a check that brings a release, straight to it.
  const unseen = unseenChoices(states, pins, readMovedFrom(deps.db));
  if (unseen.size > 0) {
    for (const [line, found] of unseen) {
      const st = states.get(line)!;
      st.pending = [...st.pending, ...found];
    }
    steps = [...planClaude(rows, states, now), ...planCodex(codex, states, now)];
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
  const { counts, applied } = await applyFollow(deps.db, kept, plan, new Date(now).toISOString());
  if (applied.length > 0) {
    const lines = [...new Set(applied.map((a) => `${splitPin(a.from).bare} -> ${splitPin(a.to).bare}`))].join(", ");
    log(`[model-follow] ${lines}: moved ${describeCounts(counts)}`);
  }
  return { counts, applied, refused };
}
