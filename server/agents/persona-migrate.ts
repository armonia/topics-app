/**
 * One-time migration: the principal agent's `SOUL.md` used to carry both the
 * generic base (now `runtime/agents/base/SOUL.md`) and the user's always-valid
 * directives (now the rules layer, `<home>/RULES.md`). This splits the two out
 * of that file.
 *
 * Classifying the agent's current `SOUL.md` into "generic" (drop — it now
 * lives in the shipped base), "directives" (move to `RULES.md`) and
 * "agent-specific" (keep — e.g. permissions naming people) is a judgment
 * call on real prose, made once by whoever runs this against the real
 * `jarvis-channels` home. `migratePrincipalSoul` only does the mechanical
 * part once that split is decided: backup both files (dated, via
 * `safeWrite`), append the directives to `RULES.md`, and replace the agent's
 * `SOUL.md` with just its own additions.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { safeWrite } from "./config-files";
import { contentLines, normalizeLine } from "../lib/no-line-loss";
import type { Paths } from "../routes/agent-config";

/**
 * The gate run before any write: lines of `before` found in none of `afters` nor in
 * `allowed` (order kept). No non-empty line may vanish unless a destination holds it
 * or the caller allowed the drop (22-23/11: the split erased "Direttive di Attilio").
 */
export function findLostLines(before: string, afters: string[], allowed: string[] = []): string[] {
  const kept = new Set<string>();
  for (const a of afters) for (const l of a.split("\n")) kept.add(normalizeLine(l));
  for (const l of allowed) kept.add(normalizeLine(l));
  return contentLines(before).filter((l) => !kept.has(l));
}

export interface PersonaSplit {
  /** What moves to the user layer — the directives that apply to every agent. */
  directives: string;
  /** What stays as this agent's own addition (e.g. permissions naming people). */
  agentAdditions: string;
}

export interface MigrationResult {
  userFile: string;
  userBackup: string | null;
  soulFile: string;
  soulBackup: string | null;
}

/** Appends to an existing `RULES.md` rather than overwriting it: a second
 *  agent migrated later must not erase the first agent's directives. */
function appendedUser(home: string, directives: string): string {
  const file = join(home, "RULES.md");
  const existing = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (!directives.trim()) return existing;
  return existing ? `${existing}\n\n${directives.trim()}` : directives.trim();
}

export interface MigrateOptions {
  /** Shipped base SOUL: a line it holds is not lost. */
  baseSoul?: string;
  /** Lines the operator explicitly accepts to discard. */
  allowDrop?: string[];
}

export function migratePrincipalSoul(paths: Paths, workspace: string, split: PersonaSplit, opts: MigrateOptions = {}): MigrationResult {
  const userFile = join(paths.home, "RULES.md");
  const soulFile = join(workspace, "SOUL.md");

  // Gate before any write or backup: every line of the old SOUL must land somewhere.
  const newUser = appendedUser(paths.home, split.directives);
  const before = existsSync(soulFile) ? readFileSync(soulFile, "utf8") : "";
  const lost = findLostLines(before, [split.agentAdditions, newUser, opts.baseSoul ?? ""], opts.allowDrop);
  if (lost.length) {
    const shown = lost.slice(0, 5).map((l) => `  - ${l}`).join("\n");
    throw new Error(`migration refused: ${lost.length} line(s) of ${soulFile} would be lost (nothing written):\n${shown}`);
  }

  const userBackup = safeWrite(userFile, `${newUser}\n`, paths.home);
  const soulBackup = safeWrite(soulFile, `${split.agentAdditions.trim()}\n`, paths.home);

  return { userFile, userBackup, soulFile, soulBackup };
}
