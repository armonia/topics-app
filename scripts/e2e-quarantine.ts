/**
 * The e2e QUARANTINE WITH AN EXPIRY: a versioned list (`scripts/e2e-quarantine.json`) of specs that
 * are out of the tier which blocks the merge queue and still run, every night, in e2e-nightly.yml.
 *
 * WHY. Measured on 20/12/2026 over 44 h: 59% of the 300 merge queue runs failed or were cancelled,
 * and of 15 red e2e jobs none had the failed spec inside its diff. The shadow quarantine
 * (scripts/e2e-shadow.ts, QG-E2E-SHADOW-01) only records and changes no outcome; this one does.
 *
 * WHAT A LISTED SPEC GETS
 *   - the queue (E2E_TIER=pr, the tier `ci.yml` plans and runs on merge_group) does NOT run it:
 *     `queueSpecs` drops it from the plan, `quarantinedGlobs` drops it from playwright.config.ts
 *     (so the `--shard=i/N` fallback drops it too), and `check:e2e-touched` skips it;
 *   - the nightly runs it: no tier, so the whole suite, and `report` records each outcome;
 *   - past its expiry the `check` command (a guard of `gates:fast`) exits 1 until the spec leaves
 *     the list or the entry is renewed with a new `reason` and a later `expires`.
 * UNDO: revert the commit which added the entry.
 *
 * THIS FILE IS A LIBRARY and must stay free of the ESM-only meta property: playwright.config.ts imports it and runs
 * on Node 20 in CI, where that property turns the CJS-transformed module into an ES module and
 * `playwright test --list` dies with "exports is not defined in ES module scope". The commands are in
 * scripts/e2e-quarantine-cli.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type QuarantineEntry = { spec: string; reason: string; card: string; expires: string };

export const LIST_PATH = resolve(__dirname, "e2e-quarantine.json");
export const SPEC_DIR = resolve(__dirname, "../tests/e2e");
export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The list. A missing file or a missing `entries` array is an error, never "nothing is quarantined". */
export function loadQuarantine(path: string = LIST_PATH): QuarantineEntry[] {
  if (!existsSync(path)) throw new Error(`e2e quarantine: ${path} does not exist`);
  const json = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
  if (!Array.isArray(json.entries)) throw new Error(`e2e quarantine: ${path} has no "entries" array`);
  return json.entries as QuarantineEntry[];
}

/** Basenames of the quarantined specs. */
export function quarantinedSpecs(entries: readonly QuarantineEntry[] = loadQuarantine()): Set<string> {
  return new Set(entries.map((e) => e.spec));
}

/** Globs for a Playwright `testIgnore`: the queue tier ignores these files. */
export function quarantinedGlobs(entries: readonly QuarantineEntry[] = loadQuarantine()): string[] {
  return entries.map((e) => `**/${e.spec}`);
}

/** The spec files the merge queue runs: the tier's files minus the quarantined ones. */
export function queueSpecs(files: readonly string[], entries: readonly QuarantineEntry[] = loadQuarantine()): string[] {
  const out = quarantinedSpecs(entries);
  return files.filter((f) => !out.has(f.split("/").pop() ?? f));
}

/** The spec files the nightly runs: all of them, quarantined included (it has no tier). */
export function nightlySpecs(files: readonly string[]): string[] {
  return [...files];
}

/** Entries whose expiry day is before `today` (both `YYYY-MM-DD`): the day of expiry itself is still valid. */
export function expiredEntries(entries: readonly QuarantineEntry[], today: string): QuarantineEntry[] {
  return entries.filter((e) => e.expires < today);
}

/** Problems that make the list itself wrong (missing field, bad date, spec that does not exist, duplicates). */
export function malformedEntries(entries: readonly QuarantineEntry[], specExists: (spec: string) => boolean): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const at = e?.spec ?? "(entry without spec)";
    for (const k of ["spec", "reason", "card", "expires"] as const) {
      if (typeof e?.[k] !== "string" || !e[k].trim()) problems.push(`${at}: field "${k}" is missing or empty`);
    }
    if (typeof e?.expires === "string" && (!ISO_DAY.test(e.expires) || Number.isNaN(Date.parse(e.expires)))) {
      problems.push(`${at}: "expires" must be YYYY-MM-DD, got "${e.expires}"`);
    }
    if (typeof e?.spec === "string" && e.spec) {
      if (!/^[\w.-]+\.spec\.ts$/.test(e.spec)) problems.push(`${at}: "spec" must be a bare file name like x.spec.ts`);
      else if (!specExists(e.spec)) problems.push(`${at}: no such file under tests/e2e`);
      if (seen.has(e.spec)) problems.push(`${at}: listed twice`);
      seen.add(e.spec);
    }
  }
  return problems;
}

type PwSuite = { file?: string; suites?: PwSuite[]; specs?: Array<{ title?: string; file?: string; tests?: Array<{ status?: string }> }> };

/** Per quarantined spec file: how many tests ended in each status in a Playwright JSON report. */
export function outcomes(report: { suites?: PwSuite[] }, entries: readonly QuarantineEntry[]): Map<string, Record<string, number>> {
  const listed = quarantinedSpecs(entries);
  const res = new Map<string, Record<string, number>>();
  const walk = (s: PwSuite) => {
    for (const c of s.suites ?? []) walk(c);
    for (const sp of s.specs ?? []) {
      const base = (sp.file ?? s.file ?? "").split("/").pop() ?? "";
      if (!listed.has(base)) continue;
      const row = res.get(base) ?? {};
      for (const t of sp.tests ?? []) row[t.status ?? "unknown"] = (row[t.status ?? "unknown"] ?? 0) + 1;
      res.set(base, row);
    }
  };
  for (const s of report.suites ?? []) walk(s);
  return res;
}

export function check(entries: readonly QuarantineEntry[], today: string, specExists: (spec: string) => boolean): { code: number; lines: string[] } {
  const lines: string[] = [];
  const bad = malformedEntries(entries, specExists);
  for (const p of bad) lines.push(`e2e quarantine: ${p}`);
  const old = expiredEntries(entries, today);
  for (const e of old) {
    lines.push(
      `e2e quarantine: ${e.spec} expired on ${e.expires} (card ${e.card}). Take it out of scripts/e2e-quarantine.json, ` +
        "or renew it there with a new reason and a later expires.",
    );
  }
  if (!lines.length) lines.push(`e2e quarantine: ${entries.length} spec(s), none expired on ${today}.`);
  return { code: bad.length || old.length ? 1 : 0, lines };
}
