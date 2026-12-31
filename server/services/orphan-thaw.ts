/**
 * THE ROUND FOR WHAT NOBODY WILL EVER CONTINUE: a process that is stopped, whose
 * parent is dead, and that Topics started. The ledger and the guards of a freeze
 * cover what we stopped and wrote down; this covers the rest (a child born after
 * the record, a freezer of another copy of the server, a `slot.ts` that died).
 *
 * It wakes them. Thirty seconds later the disposable ones (a test browser, a
 * check) that are still there are closed: their owner is gone, nothing will
 * read their result. A process Topics did not start is never touched, and what
 * belongs to the person's own shell is woken and never closed.
 */
import { captureWithDeadline } from "../lib/bounded-capture";
import { readEnvOrigin, readEnvSessionKey, type TopicsOrigin } from "../../scripts/lib/bridge/detached-lineage";
import { FREEZE_MAX_MS } from "../../shared/swap-freeze";
import type { LedgerFile } from "./swap-freeze-ledger";

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  /** `ps -o lstart=`: with the pid, the identity of a process. */
  lstart: string;
  command: string;
}

/** `ps -axo pid=,ppid=,pgid=,stat=,lstart=,command=` in the C locale. */
export function parseProcRows(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/);
    if (m) rows.push({ pid: +m[1]!, ppid: +m[2]!, pgid: +m[3]!, stat: m[4]!, lstart: m[5]!, command: m[6]! });
  }
  return rows;
}

/** Playwright's own browsers: its cache folder, its throwaway profile, its pipe. */
const TEST_BROWSER = /ms-playwright|playwright_[a-z]*dev_profile|--remote-debugging-pipe\b/;
const CHECK_COMMAND = /\b(?:vitest|jest|tsc|eslint|knip|playwright\s+test|bun\s+test)\b/;

/** What may be closed once its parent is gone: nobody is left to read what it would answer. */
export function isDisposable(command: string): boolean {
  return TEST_BROWSER.test(command) || CHECK_COMMAND.test(command);
}

export interface OrphanThawDeps {
  /** A fresh table, or `null` when `ps` did not answer. */
  table(): Promise<ProcRow[] | null>;
  /** Who started it, `null` when nothing says it was Topics. */
  originOf(pid: number): TopicsOrigin | null;
  /** Whether it was started from the person's own shell. */
  personal(pid: number): boolean;
  /** Pids and process groups a live freeze holds stopped on purpose. */
  held(): ReadonlySet<number>;
  signal(pid: number, sig: "SIGCONT" | "SIGTERM" | "SIGKILL"): void;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  selfPid: number;
  settleMs?: number;
  graceMs?: number;
}

export interface OrphanSweep {
  woken: number[];
  closed: number[];
}

function treeOf(rows: readonly ProcRow[], root: ProcRow): ProcRow[] {
  const out = [root];
  const seen = new Set([root.pid]);
  for (let i = 0; i < out.length; i++) {
    for (const row of rows) {
      if (row.ppid === out[i]!.pid && !seen.has(row.pid)) { seen.add(row.pid); out.push(row); }
    }
  }
  return out;
}

const send = (deps: OrphanThawDeps, pid: number, sig: "SIGCONT" | "SIGTERM" | "SIGKILL"): void => {
  try { deps.signal(pid, sig); } catch { /* gone between the read and the signal */ }
};

/** The signal to each process of the tree, and to the groups the tree leads or sits in. */
function signalTree(deps: OrphanThawDeps, tree: readonly ProcRow[], sig: "SIGCONT" | "SIGTERM" | "SIGKILL"): void {
  // Waking a whole group is harmless; ending one only where a member of the tree leads it.
  const groups = new Set(tree.filter((r) => r.pgid > 1 && (sig === "SIGCONT" || r.pgid === r.pid)).map((r) => r.pgid));
  for (const pgid of groups) send(deps, -pgid, sig);
  for (const row of tree) if (row.pid > 1 && row.pid !== deps.selfPid) send(deps, row.pid, sig);
}

export async function sweepOrphans(deps: OrphanThawDeps): Promise<OrphanSweep> {
  const result: OrphanSweep = { woken: [], closed: [] };
  const rows = await deps.table();
  if (rows === null) return result;
  const held = deps.held();
  const found: { root: ProcRow; disposable: boolean }[] = [];
  for (const root of rows) {
    if (root.ppid !== 1 || !root.stat.startsWith("T") || root.pid <= 1 || root.pid === deps.selfPid) continue;
    if (held.has(root.pid) || held.has(root.pgid)) continue;
    const tree = treeOf(rows, root);
    const rootOrigin = deps.originOf(root.pid);
    const ours = rootOrigin !== null ? tree : tree.filter((r) => deps.originOf(r.pid) !== null);
    if (ours.length === 0) continue;
    signalTree(deps, ours, "SIGCONT");
    result.woken.push(root.pid);
    deps.log(`[orphan-thaw] continued ${root.pid}, stopped with a dead parent: ${root.command.slice(0, 120)}`);
    // Closing asks for more than waking: the root itself must be ours.
    if (rootOrigin !== null && !tree.some((r) => deps.personal(r.pid))) {
      found.push({ root, disposable: rootOrigin === "check" || tree.some((r) => isDisposable(r.command)) });
    }
  }
  const disposable = found.filter((f) => f.disposable).map((f) => f.root);
  if (disposable.length === 0) return result;

  await deps.sleep(deps.settleMs ?? 30_000);
  const later = await deps.table();
  if (later === null) return result;
  const closing: ProcRow[] = [];
  for (const root of disposable) {
    const now = later.find((r) => r.pid === root.pid && r.lstart === root.lstart);
    if (!now || now.ppid !== 1) continue;
    const tree = treeOf(later, now);
    signalTree(deps, tree, "SIGTERM");
    closing.push(...tree);
    result.closed.push(root.pid);
    deps.log(`[orphan-thaw] closing ${root.pid}, a disposable process nobody owns: ${root.command.slice(0, 120)}`);
  }
  if (closing.length === 0) return result;
  await deps.sleep(deps.graceMs ?? 5_000);
  const last = await deps.table();
  if (last === null) return result;
  signalTree(deps, last.filter((r) => closing.some((c) => c.pid === r.pid && c.lstart === r.lstart)), "SIGKILL");
  return result;
}

/** What the live freezes of this server hold: never woken before the cap. */
export function heldByLedger(file: LedgerFile, now: number): Set<number> {
  const held = new Set<number>();
  for (const tree of file.active) {
    if (now - tree.frozenAt >= FREEZE_MAX_MS) continue;
    for (const batch of tree.batches) {
      for (const p of batch.pids) held.add(p.pid);
      for (const g of batch.groups) held.add(g.pgid);
    }
  }
  return held;
}

export async function readOrphanTable(): Promise<ProcRow[] | null> {
  const capture = await captureWithDeadline(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=,command=", "-ww"], 4_000, { LC_ALL: "C" });
  return capture === null ? null : parseProcRows(capture.text);
}

const EVERY_MS = 3 * 60_000;
/** The first round of a boot: after the ledger's own thaw has run. */
const BOOT_DELAY_MS = 15_000;

/**
 * Whether a process was started from one of the person's own shells: the fleet
 * saw it under one before it was detached, or its environment names one.
 */
export function ofPersonalShell(
  pid: number,
  i: { detached: ReadonlyMap<string, readonly number[]>; personal: ReadonlySet<string>; jobs?: ReadonlySet<number>; sessionKeyOf: (pid: number) => string | null },
): boolean {
  if (i.jobs?.has(pid)) return true;
  if ([...i.personal].some((key) => i.detached.get(key)?.includes(pid))) return true;
  const key = i.sessionKeyOf(pid);
  return key !== null && i.personal.has(key);
}

export function startOrphanThaw(i: {
  ledger: { snapshot(): LedgerFile };
  /** Pids the fleet saw under a chat before they were detached from it. */
  detached: () => ReadonlyMap<string, readonly number[]>;
  /** The sessions that are a person's own shell (`lib/heat-jobs.ts`). */
  personal: (() => ReadonlySet<string>) & { jobs(): ReadonlySet<number> };
  log: (line: string) => void;
}): void {
  if (process.platform === "win32") return;
  let running = false;
  const round = (): void => {
    if (running) return;
    running = true;
    const seen = new Set([...i.detached().values()].flat());
    void sweepOrphans({
      table: readOrphanTable,
      originOf: (pid) => readEnvOrigin(pid) ?? (seen.has(pid) ? "agent" : null),
      personal: (pid) => ofPersonalShell(pid, { detached: i.detached(), personal: i.personal(), jobs: i.personal.jobs(), sessionKeyOf: readEnvSessionKey }),
      held: () => heldByLedger(i.ledger.snapshot(), Date.now()),
      signal: (pid, sig) => { process.kill(pid, sig); },
      sleep: (ms) => Bun.sleep(ms),
      log: i.log,
      selfPid: process.pid,
    })
      .catch((err) => i.log(`[orphan-thaw] round failed: ${String(err)}`))
      .finally(() => { running = false; });
  };
  setTimeout(round, BOOT_DELAY_MS).unref?.();
  setInterval(round, EVERY_MS).unref?.();
}
