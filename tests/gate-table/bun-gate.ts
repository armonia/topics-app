/**
 * The Bun side of the gate's truth table: runs `createAccessGate`, the gate the
 * server serves with, against a database built from `schema.sql` and the table's
 * seed, and writes down what it decided. The Rust side does the same with
 * `native/gate`; both are read from `table.json`.
 */
import { Database } from "bun:sqlite";
import { setSystemTime } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAccessGate } from "../../server/routes/access-gate";
import { isDesktopShellOrigin } from "../../server/lib/auth-gate";
import { markViaTunnel } from "../../server/lib/tunnel";

export interface World { now: number; daemonToken: string; seed: string[] }

export interface GateRequest {
  method: string;
  /** The request target as on the wire: path and query. */
  target: string;
  /** Header values as latin-1 strings, in wire order. */
  headers: Array<[string, string]>;
  peer: string | null;
  tunnel?: boolean;
  authOff?: boolean;
  allowedOrigins?: string;
}

export interface Verdict {
  /** `allow`, `<status> <code>`, or `error` (the gate threw: a 500, nothing served). */
  verdict: string;
  body?: string;
  cors?: string;
  identity?: string;
  effects?: string[];
}

export const SCHEMA_FILE = resolve(import.meta.dir, "schema.sql");

export function openWorld(world: World): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(SCHEMA_FILE, "utf8"));
  for (const statement of world.seed) db.run(statement);
  return db;
}

interface Stamped {
  role: string;
  deviceId: string | null;
  principal: { principals: Array<{ kind: string; id: string }>; confined: boolean; rev: number } | null;
  delegatedAuthorizationId?: string;
  delegatedCapabilityId?: string;
}

/** One line per identity, written the same way by `native/gate/tests/truth_table.rs`. */
function describeIdentity(id: Stamped): string {
  const parts = [id.role];
  if (id.deviceId) parts.push(`device=${id.deviceId}`);
  if (id.principal) {
    parts.push(`principals=${id.principal.principals.map((p) => `${p.kind}:${p.id}`).sort().join(",")}`);
    parts.push(id.principal.confined ? "confined" : "unconfined", `rev=${id.principal.rev}`);
  }
  if (id.delegatedAuthorizationId) parts.push(`delegated=${id.delegatedAuthorizationId}/${id.delegatedCapabilityId}`);
  return parts.join(" ");
}

const ENV = ["TOPICS_HOME", "TOPICS_AUTH_OFF", "TOPICS_ALLOWED_ORIGINS"] as const;

/** Runs `use` with a runner for the world; the process environment is put back afterwards. */
export function withBunGate<T>(world: World, use: (run: (request: GateRequest) => Verdict) => T): T {
  const saved = ENV.map((name) => [name, process.env[name]] as const);
  const home = mkdtempSync(join(tmpdir(), "gate-table-"));
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: world.daemonToken, startedAt: "2026-01-01T00:00:00Z" }));
  process.env.TOPICS_HOME = home;
  setSystemTime(new Date(world.now));
  const log = console.log;
  console.log = () => {};
  // One database for every question: what a question writes is rolled back before the next.
  const db = openWorld(world);
  try {
    return use((request) => {
      db.run("BEGIN");
      try {
        return runOne(db, request);
      } finally {
        db.run("ROLLBACK");
      }
    });
  } finally {
    db.close();
    console.log = log;
    setSystemTime();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

function runOne(db: Database, r: GateRequest): Verdict {
  if (r.authOff) process.env.TOPICS_AUTH_OFF = "1";
  else delete process.env.TOPICS_AUTH_OFF;
  process.env.TOPICS_ALLOWED_ORIGINS = r.allowedOrigins ?? "";

  const lastSeen = () => db.query("SELECT id, last_seen_at FROM devices ORDER BY id").all() as Array<{ id: string; last_seen_at: number | null }>;
  const nodes = () => (db.query("SELECT device_id FROM node_devices ORDER BY device_id").all() as Array<{ device_id: string }>).map((n) => n.device_id);
  const [seenBefore, nodesBefore] = [lastSeen(), nodes()];

  const headers = new Headers();
  for (const [name, value] of r.headers) headers.append(name, value);
  const req = new Request(`http://localhost${r.target}`, { method: r.method, headers });
  if (r.tunnel) markViaTunnel(req);
  const stamped = new WeakMap<Request, Stamped>();
  const gate = createAccessGate({
    // `corsAllowOrigin` of `server/boot/http.ts`: the desktop shell, or nothing.
    corsAllowOrigin: (q: Request) => (isDesktopShellOrigin(q.headers.get("origin") || "") ? q.headers.get("origin")! : ""),
    ctx: { db },
    identityByRequest: stamped,
  } as unknown as Parameters<typeof createAccessGate>[0]);
  const server = { requestIP: () => (r.peer === null ? null : { address: r.peer }) } as unknown as Parameters<typeof gate>[1];

  let refused: Response | undefined;
  try {
    refused = gate(req, server, new URL(req.url).pathname, r.method, false);
  } catch {
    return { verdict: "error" };
  }

  const out: Verdict = { verdict: "allow" };
  if (refused) {
    // The body is built from a string by the gate: read it synchronously through the same JSON.
    out.verdict = String(refused.status);
    const cors = refused.headers.get("access-control-allow-origin");
    if (cors) out.cors = cors;
    pending.push({ verdict: out, response: refused });
  }
  const identity = stamped.get(req);
  if (identity) out.identity = describeIdentity(identity);
  const effects = lastSeen().flatMap((d, i) => (d.last_seen_at === seenBefore[i]!.last_seen_at ? [] : [`touch:${d.id}`]));
  effects.push(...nodes().filter((id) => !nodesBefore.includes(id)).map((id) => `node:${id}`));
  if (effects.length) out.effects = effects;
  return out;
}

const pending: Array<{ verdict: Verdict; response: Response }> = [];

/** Refusal bodies are read after the synchronous run: status becomes `<status> <code>`. */
export async function readBodies(): Promise<void> {
  for (const { verdict, response } of pending.splice(0)) {
    verdict.body = await response.text();
    verdict.verdict = `${response.status} ${(JSON.parse(verdict.body) as { code: string }).code}`;
  }
}
