/**
 * Standing cleanup of throwaway folders that regrow on their own (agent scratch,
 * migration clones, test sandboxes). The rule lives in the data folder: a list of
 * {dir, prefixes, olderThanDays}. It is OFF until someone turns it on, and what it
 * judges is only a direct child of `dir` whose name starts with one of the prefixes.
 * A child goes when its NEWEST file is older than the window and no process holds a
 * file open in it. Symlinks and anything outside the listed directories are never touched.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPrimaryRole } from "../../scripts/lib/db/primary-role";

interface TempHygieneTarget {
  /** Folder whose direct children are judged. */
  dir: string;
  /** A child is considered only when its name starts with one of these. */
  prefixes: string[];
  /** Days since the newest file inside before the child can go. */
  olderThanDays: number;
}

export interface TempHygieneRule {
  enabled: boolean;
  targets: TempHygieneTarget[];
}

interface TempHygieneReport {
  removed: string[];
  freedBytes: number;
  skippedOpen: number;
}

/** Only what Topics itself leaves behind; anything else is the user's to add. */
function defaultTempHygieneRule(): TempHygieneRule {
  return {
    enabled: false,
    targets: [{ dir: tmpdir(), prefixes: ["topics-test-data-", "primary-switch-probe-"], olderThanDays: 3 }],
  };
}

const ruleFile = (dataDir: string) => join(dataDir, "temp-hygiene-rule.json");

/** Anything unusable is dropped, so a bad write never widens what gets deleted. */
export function normalizeTempHygieneRule(raw: unknown): TempHygieneRule {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const targets: TempHygieneTarget[] = [];
  for (const t of Array.isArray(r.targets) ? r.targets : []) {
    const o = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
    const prefixes = Array.isArray(o.prefixes) ? o.prefixes.filter((p): p is string => typeof p === "string" && p.length >= 3) : [];
    const days = typeof o.olderThanDays === "number" && Number.isFinite(o.olderThanDays) && o.olderThanDays >= 1 && o.olderThanDays <= 3650 ? Math.floor(o.olderThanDays) : 3;
    if (typeof o.dir === "string" && o.dir.startsWith("/") && o.dir.length > 1 && prefixes.length > 0) {
      targets.push({ dir: o.dir, prefixes, olderThanDays: days });
    }
  }
  return { enabled: r.enabled === true, targets };
}

function readTempHygieneRule(dataDir: string): TempHygieneRule {
  try {
    return normalizeTempHygieneRule(JSON.parse(readFileSync(ruleFile(dataDir), "utf8")));
  } catch { return defaultTempHygieneRule(); }
}

/** The children the rule names, old or not: what the disk space page weighs. Listing them removes nothing. */
export function tempHygieneFolders(dataDir: string): string[] {
  return readTempHygieneRule(dataDir).targets.flatMap((t) => {
    try {
      return readdirSync(t.dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && t.prefixes.some((p) => e.name.startsWith(p)))
        .map((e) => join(t.dir, e.name));
    } catch { return []; }
  });
}

/** Newest mtime and total size under `path`; symlinks are measured, not followed. */
function measure(path: string): { newest: number; bytes: number } {
  let newest = 0;
  let bytes = 0;
  const walk = (p: string) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory()) {
      let names: string[] = [];
      try { names = readdirSync(p); } catch { /* unreadable: counts as what we saw */ }
      for (const n of names) walk(join(p, n));
    } else bytes += st.size;
  };
  walk(path);
  return { newest, bytes };
}

/**
 * True when some process may have a file open under `dir`. Fail closed: a missing or
 * timed-out `lsof` (no status) or any unexpected exit code reads as "open", so the
 * directory is kept. lsof exits 1 with empty output when nothing is open.
 */
export function holdsOpenFile(dir: string, run: typeof spawnSync = spawnSync): boolean {
  const r = run("lsof", ["+D", dir], { timeout: 30_000, encoding: "utf8" });
  if (r.error || r.status === null) return true;
  if (r.status === 0) return String(r.stdout ?? "").trim().length > 0;
  return r.status !== 1;
}

interface TempHygieneDeps {
  now?: number;
  isOpen?: (dir: string) => boolean;
  remove?: (path: string) => void;
}

export function runTempHygiene(rule: TempHygieneRule, deps: TempHygieneDeps = {}): TempHygieneReport {
  const report: TempHygieneReport = { removed: [], freedBytes: 0, skippedOpen: 0 };
  if (!rule.enabled) return report;
  const now = deps.now ?? Date.now();
  const isOpen = deps.isOpen ?? holdsOpenFile;
  const remove = deps.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true }));
  for (const t of rule.targets) {
    if (!existsSync(t.dir)) continue;
    const cutoff = now - t.olderThanDays * 86_400_000;
    let names: string[] = [];
    try { names = readdirSync(t.dir); } catch { continue; }
    for (const name of names) {
      if (!t.prefixes.some((p) => name.startsWith(p))) continue;
      const path = join(t.dir, name);
      let st;
      try { st = lstatSync(path); } catch { continue; }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const { newest, bytes } = measure(path);
      if (newest >= cutoff) continue;
      if (isOpen(path)) { report.skippedOpen++; continue; }
      try {
        remove(path);
        report.removed.push(path);
        report.freedBytes += bytes;
      } catch { /* kept: next round tries again */ }
    }
  }
  return report;
}

const ONE_HOUR = 60 * 60 * 1000;

/** Boot: a round shortly after start, then hourly. Nodes and retired roles never clean. */
export function startTempHygiene(dataDir: string): void {
  const safeRun = () => {
    if (getPrimaryRole()?.isPrimary() === false) return;
    try {
      const rep = runTempHygiene(readTempHygieneRule(dataDir));
      if (rep.removed.length) console.log(`[temp-hygiene] ${rep.removed.length} removed, ${(rep.freedBytes / 1048576).toFixed(0)} MB freed, ${rep.skippedOpen} kept open`);
    } catch (e) { console.warn("[temp-hygiene] round failed:", e instanceof Error ? e.message : e); }
  };
  setTimeout(() => {
    safeRun();
    setInterval(safeRun, ONE_HOUR).unref?.();
  }, 10 * 60_000).unref?.();
}
