/**
 * The connections registry and its renewal round (card 3f468723).
 *
 * The rows live in one JSON file in the data dir (commands and states only,
 * never a secret). A round walks every row:
 *
 *   1. run the check; exit 0 = valid, stdout may report `expiresAt`;
 *   2. valid but expiring within 24 h, or not renewed for 24 h: renew now
 *      (some services revoke tokens nobody uses);
 *   3. check failed: renew ONCE, check again. Recovered = back to valid and
 *      the alert closes by itself. Still failing = "expired" the first round
 *      (retry on the next one), "needs-person" from the second consecutive
 *      round on, which is the only state that calls a person.
 *
 * The runner and the clock are injected so the rules are testable without
 * spawning anything.
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { resolveDataDir, resolveStateDir } from "../../scripts/lib/state/data-dir";
import {
  CONNECTION_EARLY_RENEW_MS,
  CONNECTION_MAX_RENEW_AGE_MS,
  type AccessKind,
  type ConnectionRow,
} from "../../shared/connections";

export interface RunResult { code: number; stdout: string }
export type CommandRunner = (argv: string[]) => Promise<RunResult>;

export function connectionsFile(): string {
  return join(resolveDataDir(resolveStateDir(process.cwd())), "connections.json");
}

export function loadConnections(file = connectionsFile()): ConnectionRow[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? (parsed as ConnectionRow[]) : [];
  } catch {
    return [];
  }
}

export function saveConnections(rows: ConnectionRow[], file = connectionsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(rows, null, 2), { mode: 0o600 });
}

const KINDS: AccessKind[] = ["browser-session", "cli-token", "oauth"];

function argv(v: unknown): string[] | null {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0) ? (v as string[]) : null;
}

/** Validates a body from the API; null when it is not a usable row. */
export function newConnection(body: unknown): ConnectionRow | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const check = argv(b.checkCommand);
  const renew = argv(b.renewCommand);
  if (typeof b.name !== "string" || !b.name.trim() || !check || !renew) return null;
  const kind = KINDS.includes(b.kind as AccessKind) ? (b.kind as AccessKind) : "cli-token";
  return {
    id: randomUUID(),
    name: b.name.trim(),
    kind,
    checkCommand: check,
    renewCommand: renew,
    usedBy: typeof b.usedBy === "string" ? b.usedBy : "",
    status: "unknown",
    expiresAt: null,
    lastCheckAt: null,
    lastRenewAt: null,
    failedRounds: 0,
    ...(kind === "browser-session" && typeof b.site === "string" && b.site.trim() ? { site: b.site.trim().toLowerCase() } : {}),
    ...(typeof b.account === "string" && b.account.trim() ? { account: b.account.trim() } : {}),
  };
}

async function check(run: CommandRunner, row: ConnectionRow): Promise<{ ok: boolean; expiresAt: string | null }> {
  const r = await run(row.checkCommand).catch(() => ({ code: 1, stdout: "" }));
  if (r.code !== 0) return { ok: false, expiresAt: null };
  try {
    const parsed = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    const at = typeof parsed?.expiresAt === "string" && Number.isFinite(Date.parse(parsed.expiresAt)) ? parsed.expiresAt : null;
    return { ok: true, expiresAt: at };
  } catch {
    return { ok: true, expiresAt: null };
  }
}

/** One row through the rules above. Returns the new row and whether it needs a person. */
export async function processConnection(
  row: ConnectionRow,
  run: CommandRunner,
  now: number,
  opts: { forceRenew?: boolean } = {},
): Promise<ConnectionRow> {
  const stamp = new Date(now).toISOString();
  let next: ConnectionRow = { ...row, lastCheckAt: stamp };
  const first = await check(run, row);

  const renewedAgo = row.lastRenewAt ? now - Date.parse(row.lastRenewAt) : Infinity;
  const expiresSoon = first.ok && first.expiresAt !== null && Date.parse(first.expiresAt) - now < CONNECTION_EARLY_RENEW_MS;
  const due = first.ok && (opts.forceRenew || expiresSoon || renewedAgo >= CONNECTION_MAX_RENEW_AGE_MS);

  if (first.ok && !due) {
    return { ...next, status: first.expiresAt ? "expiring" : "valid", expiresAt: first.expiresAt, failedRounds: 0 };
  }

  // Renew exactly once for this round, whether early or after a failure.
  const renewed = await run(row.renewCommand).catch(() => ({ code: 1, stdout: "" }));
  if (renewed.code === 0) next = { ...next, lastRenewAt: stamp };
  const second = await check(run, row);
  if (second.ok) {
    return { ...next, status: second.expiresAt ? "expiring" : "valid", expiresAt: second.expiresAt, failedRounds: 0 };
  }
  const failedRounds = row.failedRounds + 1;
  return { ...next, status: failedRounds >= 2 ? "needs-person" : "expired", expiresAt: null, failedRounds };
}

/** Walks every row; `onRecovered` / `onNeedsPerson` are the alert open/close edges. */
export async function runConnectionsRound(deps: {
  run: CommandRunner;
  now?: () => number;
  file?: string;
  onNeedsPerson?: (row: ConnectionRow) => void;
  onRecovered?: (row: ConnectionRow) => void;
}): Promise<ConnectionRow[]> {
  const now = deps.now ?? Date.now;
  const rows = loadConnections(deps.file);
  const done = new Map<string, ConnectionRow>();
  for (const row of rows) {
    const next = await processConnection(row, deps.run, now());
    if (next.status === "needs-person" && row.status !== "needs-person") deps.onNeedsPerson?.(next);
    if ((row.status === "needs-person" || row.status === "expired") && (next.status === "valid" || next.status === "expiring")) deps.onRecovered?.(next);
    done.set(next.id, next);
  }
  // A round is slow: re-read and merge by id, so a row added, removed or renewed by hand meanwhile is kept.
  const merged = loadConnections(deps.file).map((r) => done.get(r.id) ?? r);
  saveConnections(merged, deps.file);
  return merged;
}

export const defaultRunner: CommandRunner = async (cmd) => {
  // Own process group, so the deadline takes down what the command started too.
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 60_000, detached: true });
  const timer = setTimeout(() => {
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* already gone */ }
  }, 60_000);
  try {
    const stdout = await new Response(proc.stdout).text();
    return { code: await proc.exited, stdout };
  } finally {
    clearTimeout(timer);
  }
};
