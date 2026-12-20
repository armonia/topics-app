/**
 * The person's requests for a connection that only a person can fix (card 3f468723, CONN-05).
 *
 * When a round moves a connection to "needs-person", one request opens and a
 * push goes to the person's devices naming the service and the account. The
 * person answers with one of three choices: approve (run the renewal once more
 * and check again), choose another account, refuse. The answer routes are
 * reserved to the person (`isVerifiedPerson`): an agent cannot approve itself.
 *
 * One pending request per connection: a second "needs-person" edge while one
 * is open does not open another nor push again. A connection that recovers on
 * its own closes its pending request ("resolved-by-recovery"), so the alert
 * goes away without anyone answering.
 *
 * Stored in one JSON file of the data dir, mode 0600. No secret lives here,
 * only the service name and the account label the row carries.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../lib/atomic-write";
import { resolveDataDir, resolveStateDir } from "../lib/data-dir";
import type { ConnectionAnswer, ConnectionRequest, ConnectionRequestStatus, ConnectionRow } from "../../shared/connections";
import { loadConnections, processConnection, saveConnections, type CommandRunner } from "./connections-registry";

export type { ConnectionAnswer, ConnectionRequest, ConnectionRequestStatus };

export interface RequestPush { title: string; body: string; tag: string; url: string }

export function connectionRequestsFile(): string {
  return join(resolveDataDir(resolveStateDir(process.cwd())), "connection-requests.json");
}

export function loadRequests(file = connectionRequestsFile()): ConnectionRequest[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? (parsed as ConnectionRequest[]) : [];
  } catch {
    return [];
  }
}

export function saveRequests(rows: ConnectionRequest[], file = connectionRequestsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(rows, null, 2), { mode: 0o600 });
}

export function pendingRequests(file = connectionRequestsFile()): ConnectionRequest[] {
  return loadRequests(file).filter((r) => r.status === "pending");
}

/** The words of the push: the service, the account when the row has one, and the three choices. */
export function requestPush(req: Pick<ConnectionRequest, "connectionId" | "service" | "account">): RequestPush {
  const who = req.account ? `${req.service} (${req.account})` : req.service;
  return {
    title: `${who}: serve la tua conferma`, // allow-italian: push text, product default language
    body: `L'accesso a ${who} non si rinnova da solo. Approva, scegli un altro account o rifiuta.`, // allow-italian: push text, product default language
    tag: `connection-request:${req.connectionId}`,
    url: "/",
  };
}

/**
 * Opens the request for a connection that needs a person, once. Returns the
 * request and whether it was created now (false = one was already pending).
 */
export function openRequest(
  row: ConnectionRow,
  deps: { file?: string; now?: () => number; sendPush?: (p: RequestPush) => unknown } = {},
): { request: ConnectionRequest; created: boolean } {
  const rows = loadRequests(deps.file);
  const open = rows.find((r) => r.connectionId === row.id && r.status === "pending");
  if (open) return { request: open, created: false };
  const request: ConnectionRequest = {
    id: randomUUID(),
    connectionId: row.id,
    service: row.name,
    account: typeof row.account === "string" && row.account.trim() ? row.account.trim() : null,
    status: "pending",
    createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
    resolvedAt: null,
  };
  saveRequests([...rows, request], deps.file);
  // Best effort: a push that fails leaves the request pending and visible in Settings.
  try {
    const sent = deps.sendPush?.(requestPush(request));
    if (sent && typeof (sent as Promise<unknown>).catch === "function") {
      (sent as Promise<unknown>).catch((e) => console.warn("[connection-requests] push failed:", (e as Error)?.message ?? e));
    }
  } catch (e) {
    console.warn("[connection-requests] push failed:", (e as Error)?.message ?? e);
  }
  return { request, created: true };
}

function close(file: string | undefined, match: (r: ConnectionRequest) => boolean, status: ConnectionRequestStatus, now: number): ConnectionRequest | null {
  const rows = loadRequests(file);
  let closed: ConnectionRequest | null = null;
  const next = rows.map((r) => {
    if (r.status !== "pending" || !match(r)) return r;
    closed = { ...r, status, resolvedAt: new Date(now).toISOString() };
    return closed;
  });
  if (closed) saveRequests(next, file);
  return closed;
}

/** The connection came back by itself: its pending request closes and the alert goes away. */
export function resolveByRecovery(connectionId: string, deps: { file?: string; now?: () => number } = {}): ConnectionRequest | null {
  return close(deps.file, (r) => r.connectionId === connectionId, "resolved-by-recovery", (deps.now ?? Date.now)());
}

/** The two edges of `runConnectionsRound`, wired to the requests. */
export function connectionAlertHandlers(deps: { file?: string; now?: () => number; sendPush?: (p: RequestPush) => unknown } = {}) {
  return {
    onNeedsPerson: (row: ConnectionRow) => { openRequest(row, deps); },
    onRecovered: (row: ConnectionRow) => { resolveByRecovery(row.id, deps); },
  };
}

export type AnswerOutcome =
  | { ok: true; request: ConnectionRequest; connection: ConnectionRow | null }
  | { ok: false; status: 404 | 409; error: string };

/**
 * The person's answer. `approve` runs the renewal once with the given runner and
 * checks again: recovered closes the request as approved, still failing leaves
 * it pending (the person sees it did not work). `other` and `refuse` only close it.
 * The caller has already checked that the request is the person's.
 */
export async function answerRequest(
  id: string,
  answer: ConnectionAnswer,
  deps: { run: CommandRunner; file?: string; connectionsFile?: string; now?: () => number },
): Promise<AnswerOutcome> {
  const now = deps.now ?? Date.now;
  const req = loadRequests(deps.file).find((r) => r.id === id);
  if (!req) return { ok: false, status: 404, error: "not found" };
  if (req.status !== "pending") return { ok: false, status: 409, error: `already ${req.status}` };
  if (answer === "other" || answer === "refuse") {
    const closed = close(deps.file, (r) => r.id === id, answer === "other" ? "other" : "refused", now())!;
    return { ok: true, request: closed, connection: null };
  }
  const row = loadConnections(deps.connectionsFile).find((r) => r.id === req.connectionId);
  if (!row) {
    // The connection was removed: nothing to renew, the request has no subject left.
    const closed = close(deps.file, (r) => r.id === id, "approved", now())!;
    return { ok: true, request: closed, connection: null };
  }
  const next = await processConnection(row, deps.run, now(), { forceRenew: true });
  // Re-read: a round may have written in the meantime.
  saveConnections(loadConnections(deps.connectionsFile).map((r) => (r.id === next.id ? next : r)), deps.connectionsFile);
  const recovered = next.status === "valid" || next.status === "expiring";
  if (!recovered) return { ok: true, request: req, connection: next };
  const closed = close(deps.file, (r) => r.id === id, "approved", now())!;
  return { ok: true, request: closed, connection: next };
}
