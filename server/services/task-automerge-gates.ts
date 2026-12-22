// The fast static gates the land runs on a realign merge before pushing it.
// Kept apart from `task-automerge.ts`, which is already over its size ceiling.

import { join } from "path";
import { existsSync, readFileSync } from "fs";
import { installWorktreeDeps } from "../lib/worktree-install-deps";

interface ScriptResult { code: number; stdout: string; stderr: string }

/**
 * The fast static gates of the CI `gates` job, run on the realign merge before the
 * land pushes it (seconds, not the 15-40 minutes of the whole CI). Only the ones
 * the repo being landed declares: another project has none of these scripts.
 */
const STATIC_GATE_SCRIPTS = ["lint:design-system", "check:deadcode-prod", "gates:fast"];

/**
 * `red`: a gate measured the tree and rejected it (back to the agent).
 * `unmeasured`: a gate could not measure (no dependencies, unknown command, timeout or
 * slot wait): never a green, never the tree's fault, so the card goes to review.
 */
export interface StaticGateVerdict { kind: "red" | "unmeasured"; detail: string }

/** `bun run` was killed by the land's deadline (or `slot.ts` gave up waiting): exit 124. */
const TIMEOUT_EXIT_CODE = 124;
const UNKNOWN_COMMAND = /unknown command|comando sconosciuto/i;

/**
 * Extra argv for a static gate script, per script: only `lint:design-system` needs one.
 *
 * spec-flow 0.8.0's `check-design-system` defaults to `git diff <base>...HEAD`, which a
 * realign worktree cannot answer (no upstream tracking branch, often a shallow or detached
 * checkout). `--changed ","` is the same empty-list form ci.yml uses on pull requests: `bun
 * run` drops a trailing empty argv, so `--changed ""` arrives at spec-flow as a bare
 * `--changed` and it falls back to the diff anyway. spec-flow splits on commas and drops
 * blanks, so a lone comma is still the empty list. Keep this (and ci.yml's) until a delivery
 * writes `visual-proof.json` and both switch to `--base`
 * (see the card named, in ci.yml, "Prova visiva dei file UI toccati: la scrive la consegna, poi si accende in PR"). // allow-italian: exact card title, quoted
 */
function scriptArgs(script: string): string[] {
  return script === "lint:design-system" ? [script, "--changed", ","] : [script];
}

/** What an install of the worktree's dependencies reports. */
type InstallOutcome = { timedOut?: boolean; ok?: number; attempted?: number };

/**
 * First gate that is not green, or `null` when all are. The dependencies are aligned to
 * the MERGED manifest before any gate runs, even when `node_modules` already exists: a
 * live agent worktree has the branch's install, and main may have added a gate tool
 * (jscpd for `check:dup`) that it lacks, a false red the card would bounce on. An install
 * that is already in sync is a no-op of a second or two. When the install cannot finish,
 * the answer is `unmeasured`, never green and never the branch's fault.
 */
export async function runStaticGates(
  cwd: string,
  runScript: (cwd: string, args: string[]) => Promise<ScriptResult>,
  install: (cwd: string) => Promise<InstallOutcome | void> = installWorktreeDeps,
): Promise<StaticGateVerdict | null> {
  let declared: Record<string, string> = {};
  try { declared = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts ?? {}; } catch { return null; }
  const scripts = STATIC_GATE_SCRIPTS.filter((s) => declared[s]);
  if (scripts.length === 0) return null;
  const installed = await install(cwd).catch((): InstallOutcome => ({ ok: 0, attempted: 1 }));
  if (installed && installed.timedOut) {
    return { kind: "unmeasured", detail: "l'installazione delle dipendenze nel worktree della fusione è scaduta: nessun cancello ha misurato niente" };
  }
  const failed = installed && typeof installed.ok === "number" && typeof installed.attempted === "number" && installed.ok < installed.attempted;
  if (failed || !existsSync(join(cwd, "node_modules"))) {
    return { kind: "unmeasured", detail: "le dipendenze della fusione non si sono potute installare nel worktree: nessun cancello ha misurato niente" };
  }
  for (const script of scripts) {
    const r = await runScript(cwd, scriptArgs(script));
    if (r.code === 0) continue;
    const text = `${r.stderr}\n${r.stdout}`;
    const out = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const line = `bun run ${script} (exit ${r.code}): ${(out.at(-1) ?? "no output").slice(0, 300)}`;
    if (r.code === TIMEOUT_EXIT_CODE) return { kind: "unmeasured", detail: `${line} (scaduto il tempo o l'attesa dello slot: il cancello non ha misurato l'albero)` };
    if (UNKNOWN_COMMAND.test(text)) return { kind: "unmeasured", detail: `${line} (lo strumento installato non ha questo comando: non è un rosso dell'albero)` };
    return { kind: "red", detail: line };
  }
  return null;
}

/** What the agent does when the realign merge itself turned a fast static gate red. */
export const REALIGN_GATES_INSTRUCTION =
  "Il land ha riportato main dentro il tuo ramo e la fusione fa uscire rosso un cancello statico (comando e riga nel commento sopra): " +
  "non ho spinto niente e il ramo è tornato com'era. Nel tuo worktree rifai la base con `git fetch origin && git rebase origin/main` (mai un merge di main nel ramo), " +
  "correggi ciò che il cancello boccia, committa, poi rimetti in review con update_task(status=\"review\"). " +
  "Resta vietato toccare main: niente push, niente merge verso main.";
