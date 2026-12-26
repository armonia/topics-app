/**
 * A DELIVERY ON THE SAME RED, WITH NOTHING NEW OF ITS OWN, DOES NOT ENTER REVIEW.
 *
 * Card d64ad36f: four rounds delivered only a merge of main and "no new feedback" while the thread said
 * `unit-ci` was red. The red was the card's own code, one `(fail)` line of the log away. A merge of main
 * cannot fix a red the card wrote, so the delivery is refused with those lines before any command runs.
 *
 * A commit of its own on files the log does not name may still be the cure (card 87d36b82: a regenerated
 * migration list, while the log named only the tests): that round is measured, and the CI of the new
 * commit decides. It passes only if every check that was red is green there.
 *
 * Pure: no db, no git. The delivery gate reads the card and the commits and calls it.
 */
import type { CheckRun } from "./review-checks";
import type { TaskService } from "./tasks";
import { isCiEvidenceCheck } from "../../shared/board";

export interface OwnCommit { sha: string; files: string[] }

export interface SameRed {
  /** The text the card gets if the delivery is refused. */
  refusal: string;
  /** True: there is an own commit, so the CI of the new head can lift the refusal (`greenedByCi`). */
  awaitsCi: boolean;
  /** The red round as it was, to leave on the card when the new one does not replace it. */
  commit: string;
  runs: CheckRun[];
}

const FAIL_LINE = /^\(fail\)\s/;
const FILE_REF = /[\w@./-]+\.(?:tsx?|jsx?|mjs|cjs|json|sql|md|rs|py)\b/g;

/** The `(fail)` rows of the failing CI rows of a measured round, in log order, without repeats. */
export function failLinesOf(runs: readonly CheckRun[]): string[] {
  const out: string[] = [];
  for (const r of runs) {
    if (r.ok || !isCiEvidenceCheck(r)) continue;
    for (const line of (r.tail ?? "").split(/\r?\n/)) {
      const l = line.trim();
      if (FAIL_LINE.test(l) && !out.includes(l)) out.push(l);
    }
  }
  return out;
}

/** Every row of the failing CI logs: the files the stack frames name sit next to the `(fail)` rows, not on them. */
function failingLogRows(runs: readonly CheckRun[]): string[] {
  return runs.filter((r) => !r.ok && isCiEvidenceCheck(r)).flatMap((r) => (r.tail ?? "").split(/\r?\n/));
}

/** The repo paths a set of log lines name (`src/a.ts:12` counts as `src/a.ts`). */
export function citedFiles(lines: readonly string[]): string[] {
  const out = new Set<string>();
  for (const l of lines) for (const m of l.match(FILE_REF) ?? []) if (!m.includes("node_modules")) out.add(m.replace(/^\.\//, ""));
  return [...out];
}

function touches(commit: OwnCommit, cited: readonly string[]): boolean {
  return commit.files.some((f) => cited.some((c) => f === c || f.endsWith(`/${c}`) || c.endsWith(`/${f}`)));
}

/** Every CI check that was red has a green verdict in `now`; a skipped or unmeasured row is not one. */
export function greenedByCi(red: readonly CheckRun[], now: readonly CheckRun[]): boolean {
  return red.filter((r) => !r.ok && isCiEvidenceCheck(r))
    .every((r) => now.some((n) => n.cmd === r.cmd && n.ok && !n.skipped && !n.notMeasured));
}

/**
 * The measured round against what it owed. `uncured`: the delivery is refused. `kept`: the new round
 * has no red of its own to show, so the old one stays on the card (else the next delivery would owe
 * nothing), and `note` puts its refusal ahead of the measured rows.
 */
export function settleSameRed(same: SameRed | null, now: readonly CheckRun[], verdict: "pass" | "fail" | "unknown") {
  const uncured = !!same && !greenedByCi(same.runs, now);
  const kept = uncured && verdict !== "fail" ? same : null;
  return { uncured, kept, note: kept ? `${kept.refusal}\n\n` : "" };
}

/**
 * The refusal text, or null when the delivery may be measured. `prev` is the round measured before this
 * delivery; `commits` are the non-merge commits made since its commit (null = git could not say: allowed).
 */
export function sameRedRefusal(prev: { state: string | null; runs: readonly CheckRun[] }, commits: readonly OwnCommit[] | null): string | null {
  if (prev.state !== "fail" || commits === null) return null;
  const lines = failLinesOf(prev.runs);
  if (!lines.length) return null;
  const cited = citedFiles(failingLogRows(prev.runs));
  const fixed = cited.length ? commits.some((c) => touches(c, cited)) : commits.length > 0;
  if (fixed) return null;
  return [
    "Consegna non entrata in review: l'ultimo rosso della CI non è stato toccato. Dall'ultima misura non c'è un tuo commit " + // allow-italian: board notes are written in Italian like every other service comment
      (cited.length ? `che modifichi i file citati dal log (${cited.join(", ")})` : "(un merge di main non lo cura)") + // allow-italian: board notes are written in Italian like every other service comment
      (commits.length ? ", e la CI del commit nuovo non dà verde sul check rosso." : "."), // allow-italian: board notes are written in Italian like every other service comment
    "Righe `(fail)` del log:", // allow-italian: board notes are written in Italian like every other service comment
    ...lines.map((l) => `  ${l}`),
    "Correggi il codice che il log nomina, rilancia `bun run test:unit` sui file toccati, committa e riconsegna.", // allow-italian: board notes are written in Italian like every other service comment
  ].join("\n");
}

/**
 * What this delivery owes the card's red, or null when it owes nothing. A delivery with no own commit
 * since the red is refused on the spot, and recorded here; one with a commit is left to `greenedByCi`.
 */
export async function sameRedGate(
  svc: Pick<TaskService, "get" | "addComment">,
  taskId: string,
  projectId: string,
  ref: { cwd: string; commit?: string | null },
  commitsSince: (cwd: string, since: string) => Promise<OwnCommit[] | null>,
): Promise<SameRed | null> {
  try {
    const prior = svc.get(taskId, { projectId })?.task;
    if (prior?.checksState !== "fail" || !prior.checksCommit || !ref.commit || prior.checksCommit === ref.commit) return null;
    const commits = await commitsSince(ref.cwd, prior.checksCommit).catch(() => null);
    const runs = prior.checks ?? [];
    const refusal = sameRedRefusal({ state: prior.checksState, runs }, commits);
    if (!refusal) return null;
    const awaitsCi = !!commits?.length;
    if (!awaitsCi) try { svc.addComment({ taskId, author: "system", kind: "comment", content: refusal }); } catch { /* the refusal counts more than its record */ }
    return { refusal, awaitsCi, commit: prior.checksCommit, runs };
  } catch { return null; /* a gate that cannot read the card measures as before */ }
}
