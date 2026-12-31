/**
 * Fixtures shared by the `primary claim` tests (MACHINE-07, MACHINE-26): a
 * node that knows a dead primary at epoch 3, the replica its restore command
 * copies, a stand-in restore command and the claim's dependencies. Temporary
 * folders and open DBs are collected in `roots` and `open`; the caller's
 * `afterEach` runs `cleanupClaimFixtures`.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type ClaimCommandRunner, type ClaimDeps, PRIMARY_ALIVE_WINDOW_MS, RESTORE_OUTPUT_ENV } from "./primary-claim";
import { createPrimaryRole, type PrimaryRole } from "../../scripts/lib/db/primary-role";
import { DB_NAME, PRIMARY_STATE_FILE } from "./primary-switch";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";

export const migration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
export const NOW = Date.parse("2026-11-28T12:00:00.000Z");
export const IDENTITY = "AGE-SECRET-KEY-1TESTONLYNOTAREALKEY";
export const REPO = join(import.meta.dir, "..", "..");
export const roots: string[] = [];
export const open: Database[] = [];

let ddl = "";

/**
 * The real `machines` table, read from a fresh DB the migrations built: the boot's identity rule
 * runs on it. The caller runs it with `DATA_DIR` out of the environment, or `initDatabase` would
 * open the suite's own DB instead of the fresh one; this module never touches that variable
 * (`tests/unit/state-dir-single-door.test.ts`).
 */
export function readMachinesDdl(): string {
  const root = mkdtempSync(join(tmpdir(), "primary-claim-schema-"));
  roots.push(root);
  try {
    const db = initDatabase(REPO, root);
    return (db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'machines'").get() as { sql: string }).sql;
  } finally {
    closeDatabase();
  }
}

/** Set once by the test file, in its `beforeAll`. */
export function useMachinesDdl(sql: string): void {
  ddl = sql;
}

function machinesDdl(): string {
  if (!ddl) throw new Error("call useMachinesDdl(readMachinesDdl()) in beforeAll first");
  return ddl;
}

export function cleanupClaimFixtures(): void {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed by the test */ } }
  for (const r of roots.splice(0)) { try { rmSync(r, { recursive: true, force: true }); } catch { /* Windows may keep a file locked */ } }
}

/**
 * A DB file shaped like the primary's, with `messages` rows and one card. Its
 * machines are the primary itself and this node under the name the primary
 * paired it with (the tunnel's address, as in a live DB), never this node's hostname.
 */
export function primaryDb(path: string, messages: number): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, machine_id TEXT);
    CREATE TABLE topics (id TEXT PRIMARY KEY, machine_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL);`);
  db.exec(migration);
  db.exec(machinesDdl());
  for (const [id, host, url] of [["m-mac", "mac-host", null], ["m-node-as-paired", "127.0.0.1:3401", "http://127.0.0.1:3401"]] as const) {
    db.query("INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, base_url, last_heartbeat_at, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 'arm64', 'darwin', '0.0.0', 'online', ?, ?, ?, ?, ?)")
      .run(id, host, host, url, ...Array(4).fill("2026-11-01T00:00:00.000Z"));
  }
  db.query("INSERT INTO tasks (id, updated_at) VALUES ('t1', '2026-11-28T11:58:00.000Z')").run();
  for (let i = 0; i < messages; i++) db.query("INSERT INTO messages (timestamp) VALUES (?)").run(`2026-11-28T11:59:${String(i).padStart(2, "0")}.000Z`);
  db.close();
}

export function node() {
  const root = mkdtempSync(join(tmpdir(), "primary-claim-"));
  roots.push(root);
  const stateDir = join(root, "state");
  const dataDir = join(stateDir, "data");
  const appDataDir = join(root, "app-data");
  for (const d of [dataDir, appDataDir]) mkdirSync(d, { recursive: true });
  const dbPath = join(dataDir, DB_NAME);
  // The node's own DB, as a secondary: it knows the dead primary at epoch 3.
  const db = new Database(dbPath);
  open.push(db);
  db.exec(migration);
  const role = createPrimaryRole({ db, stateFile: join(appDataDir, PRIMARY_STATE_FILE), localMachineId: () => "m-node", log: () => {} });
  role.adopt({ primaryMachineId: "m-mac", epoch: 3 });
  const replicaCopy = join(root, "replica.db");
  primaryDb(replicaCopy, 5);
  return { root, stateDir, appDataDir, dbPath, db, role, replicaCopy, secretsDir: join(stateDir, ".topics-secrets"), projectsDir: join(root, "projects") };
}
export type ClaimNode = ReturnType<typeof node>;

/** The stand-in restore: copies the replica's DB where the claim asks, and records what it was given. */
export function restoreFrom(source: string | null) {
  const calls: Array<{ command: string; env: Record<string, string> }> = [];
  const run: ClaimCommandRunner = async (command, env) => {
    calls.push({ command, env });
    if (command === "channels") return null;
    if (source) copyFileSync(source, env[RESTORE_OUTPUT_ENV]!);
    return null;
  };
  return { calls, run };
}

export function deps(n: ClaimNode, run: ClaimCommandRunner, over: Partial<ClaimDeps> = {}): ClaimDeps & { restarts: number } {
  const out = {
    role: n.role as Pick<PrimaryRole, "isPrimary" | "epoch" | "state">,
    rootDir: REPO,
    hostname: hostname(),
    stateDir: n.stateDir,
    receive: { secretsDir: n.secretsDir, appDataDir: n.appDataDir, dbPath: n.dbPath, projectsDir: n.projectsDir, replica: {}, holdersOf: () => [] },
    settings: { restore: "restore-latest", ageSecret: "replica/age-identity" },
    readSecret: async (name: string) => (name === "replica/age-identity" ? IDENTITY : null),
    lastHeardFromPrimary: () => NOW - 2 * PRIMARY_ALIVE_WINDOW_MS,
    force: false,
    run,
    now: () => NOW,
    log: () => {},
    restarts: 0,
    restart: () => { out.restarts++; },
    ...over,
  };
  return out;
}
