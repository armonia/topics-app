#!/usr/bin/env bun
/**
 * Prints the `check:*` gates no workflow runs, with the written reason.
 * Logic moved from `tests/unit/check-scripts-are-wired.test.ts`, which now
 * imports it from here: one definition, no copy. The `undeclared` / `expired` /
 * `brokenPaths` strings stay identical to the test's old output (the text is
 * part of the value), and so do the REASONS reason texts — translate nothing
 * inside them. It also judges the files under `scripts/` (`script-wiring.ts`):
 * programs nobody names and folders over the limit. Exit 1 when any of those
 * three lists or those findings is non-empty, else 0.
 */
import { existsSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { stripHashComments } from "./lib/strip-comments";
import { scriptWiringProblems } from "./script-wiring";

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const WORKFLOW_DIR = join(REPO_ROOT, ".github/workflows");

/** Prefixes that declare "this is not a code gate": none may sit in a workflow. */
export const REPORT_PREFIXES = ["report:", "probe:", "measure:", "bench:"];

/** The `check:*` nobody runs, and why. `orphanReport()` demands each entry still be true. */
export const REASONS: Record<string, string> = {
  "check:req-ids":
    "lo esegue .github/workflows/pr-overlap.yml chiamando direttamente scripts/check-req-ids.ts: " +
    "quel job fa un checkout sparso senza package.json, quindi `bun run check:req-ids` li' non esiste. " +
    "Il nome in package.json serve a lanciarlo a mano.",
};

/** The package.json scripts, by name. */
export function scripts(repoRoot: string = REPO_ROOT): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as {
    scripts?: Record<string, string>;
  };
  return pkg.scripts ?? {};
}

/**
 * A workflow EXECUTES in the `run:` block and EXPLAINS in comments: without this
 * pass the first comment naming a command counts as executing it.
 */
export const stripYamlComments = stripHashComments;

/** Every workflow, as `name → EXECUTABLE source` (comments removed). */
export function workflows(repoRoot: string = REPO_ROOT): Record<string, string> {
  const dir = join(repoRoot, ".github/workflows");
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".yml") && !f.endsWith(".yaml")) continue;
    out[f] = stripYamlComments(readFileSync(join(dir, f), "utf-8"));
  }
  return out;
}

/**
 * `run <name>` with a real boundary at the tail, so `check:deadcode` never
 * matches inside `check:deadcode-blindspots`. A script DEFINITION is not an
 * invocation: `"check:any": "bun run scripts/check-any.ts"` has no `run check:any`.
 */
export function invokes(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\brun\\s+${escaped}(?![\\w:.-])`).test(source);
}

/** Who runs `name`: the workflows launching it + the other scripts launching it. */
export function invokers(name: string, all: Record<string, string>, wf: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [file, src] of Object.entries(wf)) if (invokes(src, name)) out.push(`.github/workflows/${file}`);
  for (const [key, cmd] of Object.entries(all)) if (key !== name && invokes(cmd, name)) out.push(`package.json:${key}`);
  return out;
}

export interface OrphanReport {
  /** check:* that nobody runs and that carry a written reason, name + reason. */
  declared: { name: string; reason: string }[];
  /** check:* that nobody runs and have NO reason: the defect. Same messages as the test today. */
  undeclared: string[];
  /** REASONS entries that went stale: script gone, now wired, reason too short. */
  expired: string[];
  /** Reasons naming a repo path (`scripts/…`, `.github/…`, `tests/…`, `server/…`, `client/…`) that does not exist. */
  brokenPaths: string[];
}

export function orphanReport(repoRoot: string = REPO_ROOT): OrphanReport {
  const all = scripts(repoRoot);
  const wf = workflows(repoRoot);
  const declared: { name: string; reason: string }[] = [], undeclared: string[] = [];
  for (const name of Object.keys(all).sort()) {
    if (!name.startsWith("check:")) continue;
    if (invokers(name, all, wf).length > 0) continue;
    const reason = REASONS[name];
    if (reason !== undefined) {
      declared.push({ name, reason });
      continue;
    }
    undeclared.push(
      `${name}  — definito in package.json e lanciato da NESSUNO.\n` +
        `      Un check che nessuno esegue non protegge: fa credere che la classe di difetti\n` +
        `      sia coperta. O lo cabli in .github/workflows/ci.yml, o scrivi il motivo in\n` +
        `      REASONS qui in scripts/check-gates-orfani.ts. Se misura lo stato\n` +
        `      della board e non il codice, il nome giusto e' report:* (vedi report:landed).`,
    );
  }
  const expired: string[] = [];
  for (const [name, motivo] of Object.entries(REASONS)) {
    if (!all[name]) {
      expired.push(`${name}: non esiste piu' in package.json, togli la riga da REASONS`);
      continue;
    }
    const chi = invokers(name, all, wf);
    if (chi.length > 0) expired.push(`${name}: ora e' cablato (${chi.join(", ")}), togli la riga da REASONS`);
    if (motivo.trim().length < 20) expired.push(`${name}: il motivo e' troppo corto per essere un motivo`);
  }
  const brokenPaths: string[] = [];
  for (const [name, motivo] of Object.entries(REASONS)) {
    // Repo paths quoted in backticks: `scripts/...`, `.github/...`.
    for (const m of motivo.matchAll(/`((?:scripts|\.github|tests|server|client)\/[^`\s]+)`/g)) {
      const rel = m[1];
      if (!existsSync(join(repoRoot, rel))) {
        brokenPaths.push(
          `${name}: il motivo dice che gira da \`${rel}\`, che non esiste.\n` +
            `      O il file e' stato spostato e il motivo va aggiornato, o il motivo\n` +
            `      non e' mai stato vero: in entrambi i casi il check non gira dove dice.`,
        );
      }
    }
  }
  return { declared, undeclared, expired, brokenPaths };
}

if (import.meta.main) {
  const report = orphanReport();
  for (const { name, reason } of report.declared) {
    const flat = reason.replace(/\s+/g, " ").trim(); // first sentence: up to the first `. ` or `: `, max 150 chars
    const cuts = [flat.indexOf(". "), flat.indexOf(": ")].filter((i) => i >= 0);
    const head = cuts.length > 0 ? flat.slice(0, Math.min(...cuts)) : flat;
    console.log(`  ${name} — ${head.length > 150 ? `${head.slice(0, 150)}…` : head}`);
  }
  const problems = [...report.undeclared, ...report.expired, ...report.brokenPaths];
  for (const line of problems) console.log(line);
  if (problems.length === 0) {
    console.log(`check:gates-orfani: ${report.declared.length} orfani, tutti dichiarati`);
  } else {
    console.log(`check:gates-orfani: ROSSO, ${problems.length} senza motivo o con motivo scaduto`);
  }
  const wiring = scriptWiringProblems(REPO_ROOT);
  for (const line of wiring) console.log(line);
  if (wiring.length > 0) console.log(`check:gates-orfani: RED, ${wiring.length} finding(s) under scripts/`);
  process.exit(problems.length + wiring.length === 0 ? 0 : 1);
}
