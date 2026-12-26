#!/usr/bin/env bun
/**
 * QUOTA ABOUT TO EXPIRE WHILE THE CLOUD SITS IDLE:
 * `bun scripts/check-expiring-quota.ts [--hours 72] [--cap N] [--url <server>] [--json]`
 *
 * A week of quota that renews unused is lost. This fails when all three hold:
 * an account that can still be spent renews within the window, the cloud has a
 * free seat, and the backlog holds cards that could take it. It only reads: who
 * moves a card out of the backlog stays a person (or whoever they delegated).
 *
 * Exit 0 = nothing is going to waste; 1 = alarm; 2 = not measured (server or
 * cloud row unreadable), which is never a pass.
 */
import { readDaemonToken } from "../server/mcp/topics-http";
import { topicsHome } from "../server/services/daemon-state";
import { ACCOUNT_QUOTA_THRESHOLD } from "../server/providers/claude-cloud/accounts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HOUR_MS = 3_600_000;
export const DEFAULT_WINDOW_HOURS = 72;

export interface MachineRow {
  status?: string;
  cloud?: {
    liveSessions: number;
    freeSlots: number | null;
    offReason: string | null;
    accounts: { label: string; state: string; sevenDay: number | null; weekResetsAtMs: number | null }[] | null;
  };
}

export interface BacklogCard {
  id: string;
  status: string;
  text: string;
  description?: string | null;
  priority?: number;
  parentTaskId?: string | null;
  stayLocal?: boolean;
  blockedBy?: { status: string; archived?: boolean } | null;
  labels?: { label: string }[] | null;
  queueReason?: unknown;
}

export interface IdleQuota {
  expiring: { account: string; leftPct: number; hoursLeft: number }[];
  freeSeats: number;
  freeCards: { id: string; text: string }[];
}

/** A card a cloud session could start as it is: no step, no blocker, no person or machine it waits for. */
export function isFreeCard(c: BacklogCard): boolean {
  if (c.status !== "backlog" || c.parentTaskId || c.stayLocal || c.queueReason) return false;
  if (c.blockedBy && c.blockedBy.status !== "done" && !c.blockedBy.archived) return false;
  // "decisione" is the derived label of a card that asks a person to choose.
  if (c.labels?.some((l) => l.label === "decisione")) return false; // allow-italian: stored label value
  // A description pointing into a home folder only runs on the machine that has it.
  return !/\/Users\/|~\/\./.test(c.description ?? "");
}

/** What is about to be lost, or null when nothing is. Throws when the cloud row cannot be judged. */
export function idleExpiringQuota(input: {
  machines: MachineRow[];
  cards: BacklogCard[];
  nowMs: number;
  windowHours?: number;
  /** A ceiling on cloud sessions someone set on top of the measured seats. */
  cap?: number;
}): IdleQuota | null {
  const row = input.machines.find((m) => m.cloud);
  if (!row?.cloud) return null;
  const { cloud } = row;
  if (cloud.offReason || row.status !== "online") return null;
  if (cloud.freeSlots === null || !cloud.accounts) throw new Error("the cloud row reports no seats or no accounts");
  const freeSeats = input.cap === undefined ? cloud.freeSlots : Math.max(0, Math.min(cloud.freeSlots, input.cap - cloud.liveSessions));
  const window = (input.windowHours ?? DEFAULT_WINDOW_HOURS) * HOUR_MS;
  const expiring = cloud.accounts.flatMap((a) => {
    if (a.state !== "ok" || a.sevenDay === null || a.sevenDay >= ACCOUNT_QUOTA_THRESHOLD || a.weekResetsAtMs === null) return [];
    const left = a.weekResetsAtMs - input.nowMs;
    if (left <= 0 || left > window) return [];
    return [{ account: a.label, leftPct: Math.round(100 - a.sevenDay), hoursLeft: Math.round(left / HOUR_MS) }];
  }).sort((a, b) => a.hoursLeft - b.hoursLeft);
  const freeCards = input.cards.filter(isFreeCard)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .map((c) => ({ id: c.id.slice(0, 8), text: c.text.replace(/\s+/g, " ") }));
  return expiring.length && freeSeats > 0 && freeCards.length ? { expiring, freeSeats, freeCards } : null;
}

export function describeIdleQuota(found: IdleQuota): string {
  const accounts = found.expiring.map((e) => `${e.account} ${e.leftPct}% left, renews in ${e.hoursLeft} h`).join("; ");
  const cards = found.freeCards.slice(0, 5).map((c) => `${c.id} "${c.text.slice(0, 60)}"`).join(", ");
  return `quota about to expire: ${accounts}. Free cloud seats: ${found.freeSeats}. Free backlog cards: ${found.freeCards.length}, first ${cards}`;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function numberArg(name: string): number | undefined {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} wants a number, got "${raw}"`);
  return n;
}

async function main(): Promise<number> {
  const home = topicsHome();
  const base = arg("--url") ?? `https://127.0.0.1:${JSON.parse(readFileSync(join(home, "daemon-state.json"), "utf-8")).port}`;
  const token = readDaemonToken(home);
  // The local server signs its own certificate; anything that is not loopback is verified.
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(base).hostname);
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      headers: token ? { "X-Daemon-Token": token } : {},
      signal: AbortSignal.timeout(30_000),
      ...(loopback ? { tls: { rejectUnauthorized: false } } : {}),
    } as RequestInit);
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const { machines } = await get<{ machines: MachineRow[] }>("/api/machines");
  const { tasks } = await get<{ tasks: BacklogCard[] }>("/api/all-boards/tasks?status=backlog");
  const found = idleExpiringQuota({ machines, cards: tasks, nowMs: Date.now(), windowHours: numberArg("--hours"), cap: numberArg("--cap") });
  if (process.argv.includes("--json")) console.log(JSON.stringify(found));
  else console.log(found ? describeIdleQuota(found) : "no quota going to waste");
  return found ? 1 : 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`not measured: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  });
}
