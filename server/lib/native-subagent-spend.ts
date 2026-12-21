/**
 * What a native `spawn_agent` child spends: the ledger row of each turn and the
 * ceiling that stops it (card df4e63d5).
 *
 * WHY. 42 children of one chat burned ~238 USD in two days and nothing showed:
 * their turns lived only in `messages`, so no `usage_records` row, no project
 * under `/api/live`, no alarm. Each finished turn now files one row (the
 * project is the child's cwd), and a child, or the chain of grandchildren under
 * it, that passes its ceiling is stopped and the parent is told.
 *
 * WHO READS THE ROWS. The row is the ledger's record of a child's spend. The
 * per-project totals (`project-usage`, `project-calls`, `person-usage`) skip
 * `purpose = 'subagent'` on purpose: the same turn already counts there from
 * `messages`, and reading both doubled it. The hub's `/api/live` lives outside
 * this repo and also counts `messages`, so a child's project shows there with
 * no help from this row.
 */
import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveAppDataDir } from "./data-dir";
import type { StoredMessage } from "../types";

/** Per child, in USD; `TOPICS_SUBAGENT_CAP_USD` overrides it, `0` turns the ceiling off. */
export const DEFAULT_CHILD_CAP_USD = 15;
/** Per chain (a child and every descendant), in USD; `TOPICS_SUBAGENT_CHAIN_CAP_USD`. */
export const DEFAULT_CHAIN_CAP_USD = 40;

/** Per parent chat, in USD, over `PARENT_WINDOW_MS`; `TOPICS_SUBAGENT_PARENT_CAP_USD`. Siblings add up: 42 children at 5.7 USD each stay under every per-child ceiling. */
export const DEFAULT_PARENT_CAP_USD = 50;
export const PARENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * THE FILE WINS OVER THE ENVIRONMENT, AND IT IS READ LIVE. The server inherits
 * its environment from the host process started at login, so a ceiling raised
 * with `launchctl setenv` or in the plist only counted after restarting the
 * whole app (21/12: the owner raised it and the children stayed blocked).
 * `<app data dir>/subagent-caps.json` ({"child","chain","parent"}, USD, 0 = off)
 * is re-read whenever its mtime changes, so editing it counts on the next
 * check. A missing file, broken JSON or a bad field falls back to env/default:
 * an error never turns a ceiling off.
 */
export type CapKey = "child" | "chain" | "parent";
let capsCache: { path: string; mtimeMs: number; caps: Partial<Record<CapKey, number>> } | null = null;
let warnedPath = "";

export function capsFilePath(): string {
  return process.env.TOPICS_SUBAGENT_CAPS_FILE || join(resolveAppDataDir(), "subagent-caps.json");
}

function fileCaps(): Partial<Record<CapKey, number>> {
  const path = capsFilePath();
  let mtimeMs: number;
  try { mtimeMs = statSync(path).mtimeMs; } catch (err) {
    capsCache = null;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && warnedPath !== `${path}:stat`) {
      warnedPath = `${path}:stat`;
      console.warn(`[subagent-caps] ${path} ignored: ${(err as Error).message}`);
    }
    return {};
  }
  if (capsCache && capsCache.path === path && capsCache.mtimeMs === mtimeMs) return capsCache.caps;
  const caps: Partial<Record<CapKey, number>> = {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    for (const k of ["child", "chain", "parent"] as const) {
      const n = raw?.[k];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) caps[k] = n;
    }
  } catch (err) {
    if (warnedPath !== `${path}:${mtimeMs}`) { warnedPath = `${path}:${mtimeMs}`; console.warn(`[subagent-caps] ${path} ignored: ${(err as Error).message}`); }
  }
  capsCache = { path, mtimeMs, caps };
  return caps;
}

function capFrom(key: CapKey, name: string, fallback: number): number {
  const fromFile = fileCaps()[key];
  if (fromFile !== undefined) return fromFile;
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
export const childCapUsd = (): number => capFrom("child", "TOPICS_SUBAGENT_CAP_USD", DEFAULT_CHILD_CAP_USD);
export const parentCapUsd = (): number => capFrom("parent", "TOPICS_SUBAGENT_PARENT_CAP_USD", DEFAULT_PARENT_CAP_USD);
export const chainCapUsd = (): number => capFrom("chain", "TOPICS_SUBAGENT_CHAIN_CAP_USD", DEFAULT_CHAIN_CAP_USD);

/** One row in `usage_records` for the assistant rows of a finished turn. Returns whether it wrote. */
export function recordChildTurnUsage(
  db: Database,
  child: { sessionKey: string; cwd: string | null; model: string | null },
  rows: StoredMessage[],
): boolean {
  let prompt = 0, completion = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, cents = 0;
  let model = child.model;
  for (const m of rows) {
    prompt += m.usagePromptTokens ?? 0;
    completion += m.usageCompletionTokens ?? 0;
    cacheRead += m.cacheReadTokens ?? 0;
    cacheWrite += m.cacheCreationTokens ?? 0;
    cacheWrite1h += m.cacheCreation1hTokens ?? 0;
    cents += m.costCents ?? 0;
    if ((m as { model?: string }).model) model = (m as { model?: string }).model ?? model;
  }
  if (prompt + completion === 0) return false;
  db.query(
    `INSERT INTO usage_records (timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd,
       purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, measured, project_path)
     VALUES (?, ?, (SELECT id FROM topics WHERE session_key = ?), ?, ?, ?, ?, ?, 'subagent', 'topics', ?, ?, ?, 1, ?)`,
  ).run(
    Date.now(), child.sessionKey, child.sessionKey, model ?? "unknown", prompt, completion, prompt + completion,
    cents / 100, cacheRead, cacheWrite, cacheWrite1h, child.cwd,
  );
  return true;
}

function spentUsd(db: Database, sessionKeys: string[], sinceMs?: number): number {
  if (sessionKeys.length === 0) return 0;
  const marks = sessionKeys.map(() => "?").join(",");
  const since = sinceMs === undefined ? "" : " AND timestamp >= ?";
  const r = db.query(`SELECT COALESCE(SUM(cost_cents), 0) c FROM messages WHERE role = 'assistant' AND session_key IN (${marks})${since}`).get(...sessionKeys, ...(sinceMs === undefined ? [] : [new Date(sinceMs).toISOString()])) as { c: number };
  return r.c / 100;
}

/** The session keys of every native descendant under `sessionKey`, itself excluded. */
function descendants(db: Database, sessionKey: string): string[] {
  const out: string[] = [];
  const seen = new Set([sessionKey]);
  let frontier = [sessionKey];
  while (frontier.length > 0) {
    const marks = frontier.map(() => "?").join(",");
    const rows = db.query(`SELECT session_key sk FROM subagents WHERE parent_session_key IN (${marks}) AND session_key IS NOT NULL`).all(...frontier) as Array<{ sk: string }>;
    frontier = [];
    for (const r of rows) if (!seen.has(r.sk)) { seen.add(r.sk); out.push(r.sk); frontier.push(r.sk); }
  }
  return out;
}

/** The chat that started the chain: the first ancestor that is not a child. */
function chatAbove(db: Database, sessionKey: string): string | null {
  const top = chainRoot(db, sessionKey);
  const r = db.query("SELECT parent_session_key p FROM subagents WHERE session_key = ?").get(top) as { p: string | null } | null;
  return r?.p ?? null;
}

/** The root of the chain: the topmost ancestor that is itself a child (the chat above it is not one). */
function chainRoot(db: Database, sessionKey: string): string {
  let cur = sessionKey;
  for (let i = 0; i < 32; i++) {
    const r = db.query("SELECT parent_session_key p FROM subagents WHERE session_key = ?").get(cur) as { p: string | null } | null;
    if (!r?.p) break;
    const parentIsChild = db.query("SELECT 1 x FROM subagents WHERE session_key = ?").get(r.p);
    if (!parentIsChild) break;
    cur = r.p;
  }
  return cur;
}

export interface CapVerdict { over: boolean; detail: string }

/**
 * Whether the child, or the chain it belongs to, is past its ceiling. The
 * child's own spend counts with its descendants: a grandchild's burn is its
 * parent's too, so a chain cannot slip under a per-child ceiling by fanning out.
 */
export function spendCapVerdict(db: Database, sessionKey: string, caps: { child: number; chain: number; parent?: number } = { child: childCapUsd(), chain: chainCapUsd(), parent: parentCapUsd() }): CapVerdict {
  if (caps.child > 0) {
    const own = spentUsd(db, [sessionKey, ...descendants(db, sessionKey)]);
    if (own > caps.child) return { over: true, detail: `spend cap of $${caps.child} per sub-agent reached ($${own.toFixed(2)} spent, grandchildren included)` };
  }
  if (caps.chain > 0) {
    const root = chainRoot(db, sessionKey);
    const total = spentUsd(db, [root, ...descendants(db, root)]);
    if (total > caps.chain) return { over: true, detail: `spend cap of $${caps.chain} per chain of sub-agents reached ($${total.toFixed(2)} spent)` };
  }
  const parentCap = caps.parent ?? 0;
  if (parentCap > 0) {
    const chat = chatAbove(db, sessionKey);
    if (chat) {
      const total = spentUsd(db, descendants(db, chat), Date.now() - PARENT_WINDOW_MS);
      if (total > parentCap) return { over: true, detail: `spend cap of $${parentCap} per parent chat in 24 hours reached ($${total.toFixed(2)} spent by its sub-agents)` };
    }
  }
  return { over: false, detail: "" };
}
