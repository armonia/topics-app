/**
 * Checks pre-review: i comandi che devono essere verdi perché una consegna sia
 * guardabile.
 *
 * Il protocollo di consegna chiede evidenza verificabile, ma finora l'unica cosa
 * che la rendeva vera era la buona volontà dell'agente. I gate strutturali
 * esistenti coprono il commit (`review_needs_commit`) e il riassunto
 * (`review_needs_summary`); questo copre il fatto che il codice compili — e non
 * chiedendolo all'agente, ESEGUENDOLO nel suo worktree.
 *
 * Due scelte che sembrano dettagli e non lo sono:
 *
 * - **Nessun default inferito da package.json.** Sarebbe comodo e sbagliato:
 *   `npm test` qui è la suite E2E, venti minuti, e un gate che blocca ogni
 *   consegna per venti minuti verrebbe spento il primo giorno. I comandi li
 *   dichiara l'umano per board; board senza dichiarazione = gate spento.
 * - **Sequenziali, e si ferma al primo rosso.** Un typecheck rotto rende
 *   inutile il lint che segue, e far girare comunque tutto costa minuti per
 *   produrre rumore. Chi legge vuole il PRIMO motivo, non l'elenco.
 */

// Le FORME (comando dichiarato, esito) stanno in `shared/board.ts`: le legge
// anche il client per renderizzare il gate. Qui resta l'esecuzione.
export type { ReviewCheck, CheckRun } from "../../shared/board";
import { GATES_CI_CHECK, MAX_CHECKS, NOT_MEASURED_EXIT, UNIT_CI_CHECK, isCiEvidenceCheck, type ReviewCheck, type CheckRun } from "../../shared/board";
import { findSlotReacquired, findSlotQueuedAgain, hasSlotWaiting, parseSlotAcquired, parseSlotRun } from "../../shared/slot-acquired";
import { registerFreezableRun, type FreezableRun } from "./budget-governor";
import { killCheckTree, memoryWaiter, throwIfInterrupted, throwIfStopping, type MemoryFloor } from "./review-checks-brakes";
import { psStates, slotCount } from "../../scripts/gate-slot";
import { parseGateSlowdown } from "../../shared/gate-slowdown";
import { TIME_SLACK_ENV, timeSlack, timeSlackNote } from "../../shared/test-time-slack";
import { cpus, loadavg } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recordCardLiveTree, recordCardMemPeak, treeFootprintKB } from "../lib/card-memory-peaks";
import { lowPriorityArgv } from "../lib/low-priority";
import { cpuSecondsOf, trackServerJob } from "../lib/server-jobs";
import { pinnedBunPath } from "../lib/pinned-bun-path";
import { CHECK_RUN_ENV } from "../lib/detached-lineage";
import { GATES_STEPS } from "./ci-evidence";
import { HEAVY_PROBE_ENV, HEAVY_QUEUE_ENV, runsRemotely, withRemoteFallback, type LocalGate } from "../lib/remote-check";
import { DELIVERY_STOPPED_NOTE } from "./rework-notes";
import { checksSummaryGreen } from "../../shared/person-copy";

/**
 * Quanti check al massimo: oltre, la "verifica" diventa una pipeline CI travestita.
 *
 * Sei, non cinque, dal 12/08. I cancelli di questo repo sono diventati sei
 * (`typecheck`, `lint`, `check:deadcode`, `check:emdash`, `check:migrations`,
 * `test:unit`) e con il tetto a cinque l'ultimo veniva TRONCATO in silenzio: la
 * board dichiarava sei comandi, ne salvava cinque, e la consegna arrivava in
 * review "verde" senza che la suite fosse mai girata. In quella notte tre
 * consegne su cinque erano rosse proprio sulla suite, e il rosso l'ha trovato un
 * umano al momento del land invece del cancello al momento della consegna.
 *
 * Il costo si regge perche' i check sono SEQUENZIALI e ci si ferma al primo
 * rosso: la suite, che e' l'ultima e la sola lenta, gira solo quando le cinque
 * veloci sono passate.
 *
 * The number itself now lives in `shared/board.ts` and is re-exported here, so
 * this doc stays next to the code that enforces it while the PANEL can show the
 * same figure: it used to write `/5` by hand and had been showing a cap one
 * below the real one since the day this became six.
 */
export { MAX_CHECKS };

/**
 * THE STATIC RAILS, CHAINED INTO ONE SLOT.
 *
 * The cap is six and the repo has grown ten gates. On 2026-09-03 the board's
 * six slots held typecheck, lint, check:deadcode, check:emdash,
 * check:migrations and test:unit, and NOT check:identifier-language,
 * check:comment-language, check:untraced-tests or check:spec-coverage. So a
 * card reached review green on six commands and main's CI found the red after
 * the land, when the worktree was gone and no agent was assigned any more.
 * That is KANBAN-15 read backwards: a green that measured nothing is not a
 * green.
 *
 * Raising the cap would be the wrong lever (the doc above says why: past six
 * the "verification" is a CI pipeline in disguise). The right one is the door
 * the settings PATCH itself names when it refuses a seventh check: merge two
 * commands into one. `runOne` executes the line in `sh -lc`, so a `&&` chain
 * stops at the first red and hands its exit code through UNTOUCHED: a 1 stays
 * a 1, and a 97 ("not measured") stays a 97, which is what keeps the
 * three-state verdict honest on a chained slot. Together the six links cost
 * about four seconds, measured.
 *
 * The board still declares its own commands (see the file header: no default
 * is inferred). This constant is the ONE spelling of the chain, so the
 * settings hint, the tests and whoever fills a board's slots say the same
 * string instead of six drifting copies.
 *
 * THE SAME HOLE, FOUND AGAIN AT A DIFFERENT WIDTH (2026-09-19). The chain grew
 * from six links to eleven on the live board while this constant stayed at six,
 * and eleven is still not what the CI measures: the `Static guard rails` step of
 * the `check` job runs EIGHTEEN `check:*`. Counted, name by name, the eight this
 * chain did not have were `check:any`, `check:any-budget`,
 * `check:ref-callbacks`, `check:nul`, `check:eslint-disable`,
 * `check:typography`, `check:tmp-canonical` and `check:module-mock-restore` (the last
 * one retired on 2026-10-23: a process per test file cannot hand a mock to the next).
 * Every one of them is a pure scan of the tracked files, deterministic, with no
 * bundle, no browser, no database and no network: a card could deliver green on
 * all eleven and turn main red on any of the eight, which is the same failure
 * the paragraph above describes and the same reason it is not a choice.
 *
 * SO ALL EIGHT ARE IN, and the chain is nineteen links (twenty-one since
 * `check:api-door` and `check:route-shadowing`, 2026-10-01). The two the CI step runs
 * and this chain will NOT repeat are named here so nobody adds them back
 * thinking they were forgotten:
 *  · `check:deadcode` is already a slot of its own on the board. Inside the
 *    chain it would run twice per delivery, and it is the single slowest static
 *    gate there is (a full knip pass).
 *  · `check:security` is here as `--only=data,home,secrets` and in CI as
 *    `--only=secrets,dependencies`, and that difference is deliberate on both
 *    ends: `data`/`home` look for the name and home path of whoever commits, so
 *    they mean something on this machine and nothing on a runner called
 *    `runner`, while `dependencies` is the one piece that needs the network.
 *    See the comment on that step in `.github/workflows/ci.yml`.
 * Everything else in the `check` job is out for a reason that is not about this
 * chain: `typecheck`, `lint` and the unit suite are slots of their own,
 * `check:migrations` is here and a separate CI step, and the rest
 * (`check:deadcode-blindspots`, `verify:phase30-strip`, `check:bundle`,
 * `check:route-latency`, `check:scroll-fluidity`, `check:ink`, `check:drag`,
 * `check:growth`) needs a built bundle or a bench, which is exactly the "CI
 * pipeline in disguise" the cap exists to refuse.
 *
 * THE ORDER IS THE COST, ASCENDING, and that is the whole reason the eight were
 * not simply appended. The chain stops at the first red, so the order decides
 * how long an agent waits to be told which rail broke. Measured on 2026-09-19 in
 * a worktree of this repo, on a Mac at load 24-38 (so these are ceilings, not
 * typical): tmp-canonical 0.3s, module-mock-restore 0.6s, any 1.5s,
 * ref-callbacks 6s, any-budget 11s, eslint-disable 11s, nul 58s,
 * typography 68s. The eleven that were already here cost 167s together on the
 * same machine, and they keep their relative order inside the tail: they are the
 * ones a delivery breaks most often, and re-timing eleven links to shuffle them
 * would be a change this measurement does not support.
 *
 * `review-checks.test.ts` pins the list, because a list that changes in silence
 * is the thing that produced this comment twice.
 */
export const STATIC_RAILS_CHECK: ReviewCheck = {
  name: "static-rails",
  cmd: [
    // The eight the CI measured and the board did not, cheapest first: a red
    // here comes back in under a second instead of after the slow tail.
    "bun run check:tmp-canonical",
    // A literal `fetch('/api...')` outside the client's door (2026-10-01),
    // a pure scan of client/src.
    "bun run check:api-door",
    // Two routers claiming one method + path (2026-10-01): an AST scan of the
    // router sources, 0.8s at load 40.
    "bun run check:route-shadowing",
    "bun run check:any",
    "bun run check:ref-callbacks",
    "bun run check:any-budget",
    "bun run check:eslint-disable",
    // The eleven that were already on the live board, in the order they had.
    "bun run check:emdash",
    // A backup copy (`x.md-e`, .orig, .rej, .bak) added by the branch.
    "bun run check:backup-residue",
    // A file still carrying the markers of an unresolved merge.
    "bun run check:conflict-markers",
    "bun run check:migrations",
    "bun run check:identifier-language",
    "bun run check:comment-language",
    "bun run check:gates-orfani",
    "bun run check:untraced-tests",
    // A mock.module not given back hands every later file in the shard the
    // fake: static scan so it catches the gap before the runner does.
    "bun run check:module-mock-restore",
    "bun run check:spec-coverage",
    "bun run check:sleeps",
    "bun run check:test-skips",
    "bun run check:ui-language",
    "bun run check:words",
    "bun run check:text-drafts",
    "bun run check:ui-fixtures",
    "bun run check:ui-isolation",
    "bun run check:bloat",
    "bun run check:security --only=data,home,secrets",
    "bun run check:eol",
    // The two slowest of the eight, last: by here everything cheap is green.
    "bun run check:nul",
    "bun run check:typography",
  ].join(" && "),
};
/** Righe di output tenute per ogni check. Bastano a vedere l'errore, non riempiono il DB. */
export const TAIL_LINES = 40;
/**
 * Tetto per comando. Un check che ci mette più di così non è un gate, è un blocco.
 *
 * Venti minuti, non dieci, da quando `test:unit` è il sesto cancello. La suite
 * da sola ne impiega tre o quattro; il 12/08, con cinque agenti al lavoro sulla
 * stessa macchina, è stata fermata al tetto di dieci — e la consegna
 * (`b2a3e511`) risultava bocciata per una ragione che col suo codice non
 * c'entrava niente. Il tetto deve stare sopra il caso CARICO, altrimenti misura
 * il traffico invece del lavoro.
 *
 * Restare comunque un tetto conta: oltre venti minuti il comando non è lento,
 * è appeso, e va fermato per non tenere occupata una worktree per sempre.
 *
 * It is the BASE cap, not the final one: a command that declares a slowdown
 * before it starts (`shared/gate-slowdown.ts` - the unit runner halving its
 * shards on a loaded machine) gets this multiplied by the factor it declared,
 * up to 3x. Card 40dc7674: at 2 shards under a fleet the same green suite ran
 * past twenty minutes, and the fixed cap refused a correct delivery three
 * times. A slowdown the runner ANNOUNCED is not a hang.
 */
export const DEFAULT_TIMEOUT_MS = 20 * 60_000;

/** The exit code that says NOT MEASURED. It lives in `shared/board.ts` next to
 *  the `notMeasured` flag it sets, because the card reads it too. */
export { NOT_MEASURED_EXIT };

/**
 * Legge la colonna `board_settings.review_checks`.
 *
 * Tollerante di proposito: accetta sia `[{name,cmd}]` sia un array di stringhe
 * (dove il nome è il comando stesso), perché la seconda forma è quella che uno
 * scrive a mano la prima volta. Qualunque cosa non si capisca vale "nessun
 * check" — un gate che si autodisattiva su config sporca è meglio di uno che
 * blocca ogni consegna con un errore di parsing.
 */
export function parseReviewChecks(raw: string | null | undefined): ReviewCheck[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: ReviewCheck[] = [];
  for (const item of parsed) {
    if (out.length >= MAX_CHECKS) break;
    if (typeof item === "string") {
      const cmd = item.trim();
      if (cmd) out.push({ name: cmd, cmd });
      continue;
    }
    if (item && typeof item === "object") {
      const cmd = String((item as { cmd?: unknown }).cmd ?? "").trim();
      if (!cmd) continue;
      const name = String((item as { name?: unknown }).name ?? "").trim() || cmd;
      out.push({ name, cmd });
    }
  }
  return out;
}

/** Forma canonica da salvare: quella lunga, così il nome non si perde. */
export function serializeReviewChecks(checks: ReviewCheck[]): string | null {
  const clean = checks
    .map((c) => ({ name: (c.name || "").trim() || (c.cmd || "").trim(), cmd: (c.cmd || "").trim() }))
    .filter((c) => c.cmd)
    .slice(0, MAX_CHECKS);
  return clean.length ? JSON.stringify(clean) : null;
}

/**
 * A bun test run ends with a wall of `(pass)` and `(skip)` lines, and the tail
 * is a fixed number of lines: on a suite with dozens of skips the wall is the
 * only thing that survives, so the report names the counts and never the test
 * that went red. Measured on card ca44c550, twice in a row: "1 tests failed:"
 * arrived with an empty list under it and nothing to act on.
 * So the noise is dropped BEFORE tailing. Nothing else is: a line that is not a
 * green result stays, in order, because we cannot tell in advance which one
 * carries the reason.
 */
const TEST_NOISE = /^\s*\((?:pass|skip)\)/;

/**
 * The same defect, from the other end: Node's colour warning, in PAIRS.
 *
 * `runOne` already sets `NO_COLOR` alone and never `FORCE_COLOR` (see the env
 * comment below, card 897f256b). That stopped US from setting it; it does not
 * stop PLAYWRIGHT, which sets `FORCE_COLOR` for its own node workers, and every
 * Node 22+ worker then prints two lines on stderr - the warning and the generic
 * "(Use `node --trace-warnings ...`)" pointer under it.
 *
 * A run spawns dozens of workers, so that is dozens of pairs at the very end of
 * the stream, which is exactly where `TAIL_LINES` cuts. Measured on card
 * 6133a8e8 (2026-09-11): the saved tail was 3.779 characters and 100% of it was
 * this pair repeated - the two specs that actually failed were nowhere in it,
 * and the only way to learn their names was to open the CI log by hand.
 *
 * Both lines go, and the pointer with it on purpose: it names no file, no
 * warning and no cause - it tells you to re-run with a flag. The ANSI prefix is
 * tolerated because Playwright rewrites the line in place (`ESC[1A ESC[2K`)
 * before printing it.
 */
const COLOR_WARNING_NOISE =
  // eslint-disable-next-line no-control-regex -- strips terminal escape sequences, so ESC and BEL are the point of the pattern
  /^(?:\x1b\[[0-9;]*[A-Za-z])*\s*(?:\(node:\d+\) Warning: The 'NO_COLOR' env is ignored|\(Use `node --trace-warnings)/;
const isCheckNoise = (row: string): boolean => TEST_NOISE.test(row) || COLOR_WARNING_NOISE.test(row);

/**
 * THE SAME DEFECT A THIRD TIME, and this one has no string to name.
 *
 * The two filters above each know a shape of noise by heart. This one cannot:
 * the line that buried the tail on card 392e95ae (2026-09-11) was
 * `[Security] Project path denied: /private/tmp -> /private/tmp`, a legitimate
 * warning the test server prints - once per request. It arrived some forty
 * times, interleaved with `[Warn 400] Invalid path`, and `TAIL_LINES` cut
 * exactly there: the saved tail was that pair over and over and the failing
 * test was nowhere in it. Tomorrow it will be a different sentence.
 *
 * So what repeats is dropped, whatever it says. The FIRST occurrence keeps its
 * place and carries the count, so nothing is hidden: a line that appears once
 * is untouched, and a line that appears forty times still appears - once, with
 * `[x40]` on it. Blank lines are left alone because collapsing them would weld
 * unrelated blocks together.
 *
 * Note this is not run-length collapsing: those lines ALTERNATED, so only
 * deduplication over the whole stream catches them.
 */
function collapseRepeats(rows: string[]): string[] {
  const seen = new Map<string, number>();
  for (const r of rows) if (r.trim()) seen.set(r, (seen.get(r) ?? 0) + 1);
  const done = new Set<string>();
  const out: string[] = [];
  for (const r of rows) {
    if (!r.trim()) { out.push(r); continue; }
    const n = seen.get(r) ?? 1;
    if (n === 1) { out.push(r); continue; }
    if (done.has(r)) continue;
    done.add(r);
    out.push(`${r}   [x${n}]`);
  }
  return out;
}

export function failureTail(text: string, lines = TAIL_LINES): string {
  const rows = text.replace(/\s+$/, "").split("\n");
  const kept = collapseRepeats(rows.filter((r) => !isCheckNoise(r)));
  const dropped = rows.length - kept.length;
  const body = kept.slice(Math.max(0, kept.length - lines)).join("\n");
  return dropped > 0
    ? `[${dropped} righe di rumore omesse: (pass)/(skip), avvisi colore di Node, e righe ripetute (la prima resta, col conteggio)]\n${body}`
    : body;
}

type CheckUnderWay = "running" | "queued" | "frozen"; // `queued` behind other gates of this machine, `frozen` under load

interface RunOpts {
  cwd: string;
  timeoutMs?: number;
  /** Iniettato dai test per non dipendere da processi veri. */
  spawn?: typeof runOne;
  /** Chiamato dopo ogni comando: serve a mostrare l'avanzamento senza aspettare la fine. */
  onProgress?: (run: CheckRun, index: number, total: number) => void;
  /** What a check under way is doing: from the moment it starts, and at every wait of its own. */
  onStep?: (index: number, state: CheckUnderWay) => void;
  signal?: AbortSignal;
  /**
   * Which install roots still need `bun install`, injected by the tests so they
   * never touch a real filesystem. Defaults to the real probe below.
   */
  missingInstallRoots?: (cwd: string) => string[];
  /** The card these checks belong to. It travels so a run frozen for load can
   *  say so in the right thread; absent = no note, everything else unchanged. */
  taskId?: string;
  /** Wait for free memory before each declared command (see `MemoryFloor`).
   *  Absent = no wait: the tests stay independent of this machine's memory. */
  memoryFloor?: MemoryFloor;
  /** The commit the round measures: the swap brake counts its interruptions per `taskId@commit`. */
  commit?: string | null;
  /** The footprint of a command's whole process tree, in KB. Injected by the
   *  tests; the default is the kernel's (`treeFootprintKB`). */
  sampleTreeKB?: (pid: number) => Promise<number | null>;
  /** How often the tree is sampled while a command runs. */
  treeSampleMs?: number;
}

/**
 * Three seconds: a unit shard or a tsc holds its peak for tens of seconds, and
 * one sample costs a shared `ps` table plus one `proc_pid_rusage` per process.
 */
const TREE_SAMPLE_MS = 3_000;

/** How often a `slot.ts` queueing again with its command stopped is looked at (see `watchQueueAgain`). */
const QUEUE_AGAIN_WATCH_MS = 1_000;

/** Options one command is run with, the round's plus the tree sampler. */
interface RunOneOpts {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  taskId?: string;
  /** When the round started and what it measures, for the swap brake's registry entry. */
  roundStartedAt?: number;
  commit?: string | null;
  sampleTreeKB?: (pid: number) => Promise<number | null>;
  treeSampleMs?: number;
  /** Called with every tree reading, so the round can keep its peak. */
  onTreeKB?: (kb: number) => void;
  onState?: (state: CheckUnderWay) => void;
  /** The memory wait a node-bound check pays only if it falls back here (`remote-check.ts`). */
  localGate?: LocalGate;
}

/**
 * Workspace roots that must carry a `node_modules` before any gate can run.
 *
 * "" is the repo root; the others are relative to it. Both matter here:
 * `bun run typecheck` shells straight into `client/node_modules/typescript7/bin/tsc`, so a
 * root-only install still leaves the first gate unable to start.
 */
const INSTALL_ROOTS = ["", "client"] as const;

/**
 * The install roots that a worktree is missing right now.
 *
 * `git worktree add` materialises TRACKED files only, and `node_modules` is not
 * tracked: a fresh task worktree has none until somebody installs. A root is
 * "missing" when it declares a package.json and has no node_modules next to it.
 */
function missingInstallRootsOnDisk(cwd: string): string[] {
  const out: string[] = [];
  for (const rel of INSTALL_ROOTS) {
    const dir = rel ? join(cwd, rel) : cwd;
    if (!existsSync(join(dir, "package.json"))) continue;
    if (existsSync(join(dir, "node_modules"))) continue;
    out.push(rel);
  }
  return out;
}

/**
 * Install dependencies before measuring anything.
 *
 * Without this the declared gates die on exit 127 ("command not found") long
 * before they can type-check a single line, and the board writes that up as
 * "Checks pre-review ROSSI" — a verdict indistinguishable from a real failure.
 * Measured on 2026-08-13: eight tasks carried that false red, and one of them
 * (`487ddf94`) was told to "fix it and re-commit" for a defect that never
 * existed in its code.
 *
 * A failed install is reported as a failed run rather than swallowed: an
 * environment that cannot be built is a real reason to stop, and naming it beats
 * six identical 127s.
 */
async function installMissingDeps(
  roots: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  exec: typeof runOne,
): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (const rel of roots) {
    if (opts.signal?.aborted) break;
    const where = rel ? `${rel}/` : "./";
    const run = await exec(
      { name: `bun install (${where})`, cmd: rel ? `cd ${rel} && bun install` : "bun install" },
      opts,
    );
    runs.push(run);
    if (!run.ok) break;
  }
  return runs;
}

/**
 * Esegue i check in ordine e si ferma al primo rosso.
 *
 * Ritorna solo quelli EFFETTIVAMENTE eseguiti: chi legge deve poter distinguere
 * "verde" da "non è mai partito", e un elenco di `skipped` finti direbbe l'una
 * per l'altra.
 */
export async function runReviewChecks(checks: ReviewCheck[], opts: RunOpts): Promise<CheckRun[]> {
  const remoteTemplate = process.env[HEAVY_QUEUE_ENV] ?? "";
  const exec = withRemoteFallback(opts.spawn ?? runOne, remoteTemplate, undefined, process.env[HEAVY_PROBE_ENV] ?? "");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runs: CheckRun[] = [];
  // Dependencies FIRST: a gate that cannot start measures the worktree, not the
  // delivery. Only the roots that are actually missing are installed, so a
  // warm worktree pays nothing.
  const probe = opts.missingInstallRoots ?? missingInstallRootsOnDisk;
  const missing = checks.length ? probe(opts.cwd) : [];
  throwIfStopping();
  if (missing.length && !opts.signal?.aborted) {
    const prep = await installMissingDeps(missing, { cwd: opts.cwd, timeoutMs, signal: opts.signal }, exec);
    throwIfStopping();
    // A green install is plumbing, not a verdict: it stays out of the report so
    // the reviewer keeps reading the gates they declared. A red one is the whole
    // story, and stops the round.
    if (prep.some((r) => !r.ok)) return prep;
  }
  /**
   * THE TIME FACTOR FOR THIS ROUND, decided once and passed to every command.
   *
   * The tests that wait for an event inside a window read it from the env
   * (shared/test-time-slack.ts). Measured HERE and not inside each shard,
   * because a round has to be judged by one number: the checks themselves push
   * the load up while they run, so a factor re-read halfway through would grow
   * with the very work it is timing.
   */
  const load1 = loadavg()[0] ?? 0;
  const cores = cpus().length || 1;
  const slack = timeSlack({ load: load1, cores, forced: process.env[TIME_SLACK_ENV] });
  const env = { [TIME_SLACK_ENV]: String(slack) };
  if (slack > 1) console.log(`[review-checks] ${timeSlackNote(slack, load1, cores)}`);
  const waitForMemory = memoryWaiter(opts.memoryFloor, opts.signal, opts.taskId);
  // THE ROUND'S MEMORY PEAK, which is what the admission gate prices one more
  // card at (`server/lib/card-memory-peaks.ts`). The commands run one after the
  // other, so the highest reading of any of them is the card's peak.
  let peakKB = 0;
  let ranRemote = false;
  const onTreeKB = (kb: number) => {
    if (kb > peakKB) peakKB = kb;
    if (opts.taskId) recordCardLiveTree(opts.taskId, kb / 1024);
  };
  const roundStartedAt = Date.now();
  try {
  for (const [i, check] of checks.entries()) {
    // A check bound for the node does not wait for THIS machine's memory, which
    // is what sending it away frees; if the node falls through, the local run
    // waits inside the fallback (`localGate`), exactly like any local check.
    const offloaded = runsRemotely(remoteTemplate, check.cmd);
    const released = offloaded ? () => {} : await waitForMemory(check.name);
    let run: CheckRun;
    try {
      throwIfStopping();
      throwIfInterrupted(opts.taskId);
      if (opts.signal?.aborted) break;
      opts.onStep?.(i, "running");
      run = await exec(check, {
        onState: (state) => opts.onStep?.(i, state), cwd: opts.cwd, timeoutMs, signal: opts.signal, env, taskId: opts.taskId,
        roundStartedAt, commit: opts.commit,
        sampleTreeKB: opts.sampleTreeKB, treeSampleMs: opts.treeSampleMs, onTreeKB,
        localGate: offloaded ? waitForMemory : undefined,
      });
    } finally {
      released();
    }
    if (run.ranOn === "remote") ranRemote = true;
    // Killed by the shutdown or by the swap brake: what came back is not a measurement.
    throwIfStopping();
    throwIfInterrupted(opts.taskId);
    runs.push(run);
    opts.onProgress?.(run, i, checks.length);
    if (!run.ok) break;
  }
  } finally {
    // The round is over: its tree no longer holds anything the reserve could discount.
    if (opts.taskId) recordCardLiveTree(opts.taskId, null);
  }
  // An aborted round measured a card cut in half: its peak would price the
  // next agent low, so it is not recorded. KB to the gate's gigabytes (one base with the live weight: 1024 MB per GB).
  // A round with a check on the node did not cost this machine its heavy part:
  // its peak would lower the card's reserve, which must still cover a fallback.
  if (opts.taskId && peakKB > 0 && !ranRemote && !opts.signal?.aborted) recordCardMemPeak(opts.taskId, peakKB / (1024 * 1024));
  return runs;
}

/**
 * Un comando, in una shell, dentro `cwd`.
 *
 * `sh -lc` e non un array di argomenti: la config è una riga scritta da un umano
 * (`bun run typecheck && bun test`), e spezzarla a mano sarebbe riscrivere una
 * shell peggiore. Non è una superficie nuova: i comandi li dichiara il padrone
 * della macchina nelle impostazioni della board, e gli agenti che girano qui
 * hanno già una shell.
 */
async function runOne(check: ReviewCheck, opts: RunOneOpts): Promise<CheckRun> {
  const started = Date.now();
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sampler: ReturnType<typeof setInterval> | null = null;
  /** Watches `slot.ts` while it queues again with its command stopped (see below). */
  let queueAgainWatch: ReturnType<typeof setInterval> | null = null;
  /** Deregistration from the freeze registry, hoisted so the `finally` can call
   *  it: a registry entry that outlives its process would send signals to a
   *  recycled pid. */
  let releaseFreezable: () => void = () => {};
  /** Says whose CPU this run is (`lib/server-jobs.ts`): the card's, or nobody's chat. */
  let endJob: ((cpuSeconds?: number | null) => void) | null = null;
  /**
   * TUTTO L'ALBERO, non il solo `/bin/sh`. Il comando dichiarato e' una riga di
   * shell (`bun run typecheck && bun test`), e chi lavora davvero e' un nipote:
   * `proc.kill()` chiudeva il wrapper e lasciava girare il compilatore, che
   * continuava a mangiare CPU dopo il timeout e a tenersi le sue porte.
   * Non lancia mai e non si aspetta: la riga di esito la scrive chi legge
   * `proc.exited`, che il SIGTERM sblocca da solo.
   */
  const killTree = () => {
    const pid = proc?.pid;
    if (pid) void killCheckTree(pid).catch(() => { /* gia' morto */ });
  };
  const onAbort = () => { killTree(); };
  try {
    // Cancelled before the spawn (during the node probe, or the memory wait): an abort already fired reaches no listener.
    if (opts.signal?.aborted) throw new Error("cancelled before it started");
    // At agent priority (nice 15, `utility` QoS on macOS): five tsc, an
    // eslint and four unit shards per delivery must never outrank
    // the person using this machine. See server/lib/low-priority.ts.
    // A repo that pins its Bun gets it first in the child's PATH (see pinned-bun-path.ts).
    const pinned = pinnedBunPath(opts.cwd, opts.env?.PATH ?? process.env.PATH);
    if (pinned.note) console.warn(pinned.note);
    proc = Bun.spawn(lowPriorityArgv(["/bin/sh", "-lc", check.cmd]), {
      cwd: opts.cwd,
      // Its own process group, so a kill reaches what the shell forks after
      // the descendants snapshot (`killCheckTree`).
      detached: true,
      stdout: "pipe",
      // stderr NELLO stesso flusso di stdout: il messaggio di un compilatore sta
      // di là, l'ordine fra i due conta, e due code separate lo perdono.
      stderr: "pipe",
      // ONE colour switch, not two. With `FORCE_COLOR` set as well, every Node
      // 22+ child prints "The 'NO_COLOR' env is ignored due to the
      // 'FORCE_COLOR' env being set" twice on stderr: a Playwright run spawns
      // dozens of them, and on card 897f256b (2026-09-06) those warnings were
      // the WHOLE tail - the failing spec and its error had scrolled out of the
      // 40 lines the report keeps. `NO_COLOR` alone is the standard every tool
      // here honours (Bun, Node, Playwright, tsc), and stdout is a pipe anyway.
      //
      // THE SLOT COUNT GOES EXPLICITLY, because `CI` alone switches the gate
      // semaphore off: `slotCount` returns 0 under `CI` when no count is set,
      // and `slot.ts` then takes neither a slot nor the one-run-per-name lock.
      // `CI` stays (Playwright reads it), so the count has to win over it.
      // Measured 15/09/2026: two cards' `test:unit:shards` ran 741 s and 744 s
      // side by side, both "0 s in the queue", on a server whose env had no
      // `TOPICS_GATE_SLOTS`. An explicit value, "0" included, is kept.
      env: {
        ...process.env,
        CI: "1",
        // Says Topics started it, to whoever finds it stopped and orphaned (`services/orphan-thaw.ts`).
        [CHECK_RUN_ENV]: "1",
        TOPICS_GATE_SLOTS: process.env.TOPICS_GATE_SLOTS || String(slotCount({})),
        NO_COLOR: "1",
        ...opts.env,
        ...(pinned.path ? { PATH: pinned.path } : {}),
      },
    });
    if (proc.pid) endJob = trackServerJob(proc.pid, opts.taskId ? { kind: "card", taskId: opts.taskId } : { kind: "automation", name: check.name });
    // stdout is collected whole; stderr is read as it arrives, because two of
    // its lines move the clock. `slot.ts` prints `SLOT_ACQUIRED_PREFIX` the
    // moment the command really starts, and the cap is restarted from there:
    // queueing for a slot is not the command's time (shared/slot-acquired.ts).
    // The runner prints `GATE_SLOWDOWN_PREFIX` when it has decided to take
    // longer on purpose - fewer shards on a loaded machine - and the cap is
    // stretched by the factor it declares (shared/gate-slowdown.ts).
    //
    // THE CLOCK IS A DEADLINE, not a duration: both lines rewrite it, so it is
    // kept as `clockFrom + capMs` and re-armed, instead of a fresh full cap
    // each time (which would hand a hung command an extra cap per line).
    let clockFrom = Date.now();
    let capMs = opts.timeoutMs;
    // Queued behind another run of the same gate (the waiting line): the
    // deadline is not running, and it starts from the acquired line.
    let queued = false;
    let frozenAt = 0;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (timedOut || queued || frozenAt) return;
      const left = Math.max(0, clockFrom + capMs - Date.now());
      timer = setTimeout(() => {
        // A frozen run never times out: its clock is stopped (see onFreeze).
        if (frozenAt) return;
        timedOut = true;
        killTree();
      }, left);
    };
    armTimer();
    /* THE CLOCK STOPS WHILE THE RUN IS FROZEN, and this is the whole reason the
     * governor takes callbacks instead of just sending a signal.
     *
     * A run paused for load is OUR OWN wait, not a hung command: letting its
     * deadline keep running would turn a deliberate pause into a red gate, and
     * a red gate that nobody caused is the worst kind of noise on a delivery.
     * Same rule the board already applies to the slot queue, which is why
     * `clockFrom` exists here at all. */
    const entry: FreezableRun | null = proc.pid
      ? {
          id: `${opts.taskId ?? "check"}:${check.name}:${proc.pid}`,
          pid: proc.pid,
          name: check.name,
          taskId: opts.taskId,
          startedAt: started,
          roundStartedAt: opts.roundStartedAt,
          commit: opts.commit,
          onFreeze: () => {
            // The deadline stops with the process: a timer left armed would
            // fire during the pause and invent a red.
            frozenAt = Date.now();
            if (timer) clearTimeout(timer);
            timer = null;
            opts.onState?.("frozen");
          },
          onThaw: () => {
            if (!frozenAt) return;
            clockFrom += Date.now() - frozenAt;
            frozenAt = 0;
            opts.onState?.(queued ? "queued" : "running");
            armTimer();
          },
        }
      : null;
    releaseFreezable = entry ? registerFreezableRun(entry) : () => {};
    // The tree, not the shell: the memory is in the grandchildren (bun test,
    // tsc). A reading that fails is skipped, never a reason to stop the gate.
    // The registry entry carries the latest reading too (`[memsig]`, the swap brake).
    const rootPid = proc.pid;
    if (rootPid && opts.onTreeKB) {
      const read = opts.sampleTreeKB ?? treeFootprintKB;
      const report = opts.onTreeKB;
      sampler = setInterval(() => {
        void read(rootPid).then((kb) => {
          if (kb == null || kb <= 0) return;
          if (entry) entry.treeKB = kb;
          report(kb);
        }).catch(() => {});
      }, opts.treeSampleMs ?? TREE_SAMPLE_MS);
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const outP = new Response(proc.stdout as ReadableStream<Uint8Array>).text();
    let err = "";
    let queuedMs: number | null = null;
    // After the first acquired line: the run's token, where its next slot line
    // is looked for, and when a later queue began (see below).
    let slotRun: string | null = null;
    let slotScan = 0;
    let queuedAgainAt = 0;
    let slowdown: number | null = null;
    const setQueued = (on: boolean) => {
      queued = on; if (entry) entry.queued = on;
      opts.onState?.(on ? "queued" : "running"); };
    const resumeAfterQueueAgain = () => {
      if (queueAgainWatch) clearInterval(queueAgainWatch);
      queueAgainWatch = null;
      clockFrom += Date.now() - queuedAgainAt;
      queuedAgainAt = 0;
      setQueued(false);
      armTimer();
    };
    // `slot.ts` DEAD IN THAT QUEUE leaves its command stopped in a group of its
    // own, out of `killCheckTree`'s reach once orphaned, with the stderr open:
    // the check never returned (review of 31/10, fourth round, point 4). The
    // deadline is off meanwhile, so the watch is what ends it: the group is
    // killed and the clock goes on where it was.
    const watchQueueAgain = (pid: number, group: number) => {
      if (queueAgainWatch) clearInterval(queueAgainWatch);
      queueAgainWatch = setInterval(() => {
        let gone = false;
        try { process.kill(pid, 0); gone = psStates([pid]).get(pid)?.startsWith("Z") ?? false; } catch { gone = true; }
        if (!gone || !queuedAgainAt) return;
        if (group > 1) try { process.kill(-group, "SIGKILL"); } catch { /* already gone */ }
        resumeAfterQueueAgain();
      }, QUEUE_AGAIN_WATCH_MS);
    };
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      err += decoder.decode(value, { stream: true });
      if (queuedMs === null) {
        const q = parseSlotAcquired(err);
        if (q !== null) {
          queuedMs = q;
          setQueued(false);
          clockFrom = Date.now();
          const first = parseSlotRun(err);
          if (first) { slotRun = first.run; slotScan = first.end; }
          armTimer();
        } else if (!queued && hasSlotWaiting(err)) {
          setQueued(true);
          if (timer) clearTimeout(timer);
        }
      }
      // A RUN THAT LOST ITS PLACE WHILE FROZEN QUEUES AGAIN: `slot.ts` stops
      // its command and prints the same two lines (card cda99908). The clock
      // stops on the waiting line and resumes, not restarts, on the acquired
      // one: the time the command had already run still counts.
      // Only lines with the token of the first acquired line count: a command
      // that prints "[slot] waiting ..." of its own, or a nested `slot.ts`,
      // left its deadline off for good (review of 31/10, fourth round, point 3).
      while (slotRun) {
        const rest = err.slice(slotScan);
        if (!queuedAgainAt) {
          const again = findSlotQueuedAgain(rest, slotRun);
          if (!again) break;
          queuedAgainAt = Date.now();
          setQueued(true);
          if (timer) clearTimeout(timer);
          slotScan += again.end;
          watchQueueAgain(again.pid, again.group);
        } else {
          const at = findSlotReacquired(rest, slotRun);
          if (at < 0) break;
          resumeAfterQueueAgain();
          slotScan += at;
        }
      }
      if (slowdown === null) {
        const f = parseGateSlowdown(err);
        if (f !== null && f > 1) {
          slowdown = f;
          capMs = Math.round(opts.timeoutMs * f);
          armTimer();
        }
      }
    }
    err += decoder.decode();
    const out = await outP;
    const code = await proc.exited;
    const combined = [out, err].filter((s) => s.trim()).join("\n");
    return {
      name: check.name,
      cmd: check.cmd,
      ok: !timedOut && code === 0,
      code: timedOut ? null : code,
      ms: Date.now() - started,
      timedOut,
      // Il comando ha DICHIARATO di non aver misurato (97). Campo suo e non
      // `timedOut`: dire «fermato oltre il tempo massimo» di un binario che non
      // c'e' sarebbe una bugia, e il testo del commento la ripeterebbe.
      notMeasured: code === NOT_MEASURED_EXIT,
      ...(queuedMs !== null ? { queuedMs } : {}),
      ...(slowdown !== null ? { slowdown } : {}),
      tail: failureTail(combined) || (timedOut ? "(nessun output prima del timeout)" : "(nessun output)"),
    };
  } catch (e) {
    // Non è partito proprio: cwd sparita, /bin/sh assente. Rosso, ma con il
    // motivo giusto — se dicesse "check fallito" l'agente andrebbe a cercare un
    // bug che non c'è.
    return {
      name: check.name,
      cmd: check.cmd,
      ok: false,
      code: null,
      ms: Date.now() - started,
      timedOut: false,
      tail: "",
      spawnError: e instanceof Error ? e.message : String(e),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (sampler) clearInterval(sampler);
    if (queueAgainWatch) clearInterval(queueAgainWatch);
    endJob?.(proc ? cpuSecondsOf(proc) : null);
    releaseFreezable();
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

function fmtMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/**
 * Il commento che finisce nel thread. Verde: una riga, è evidenza, non un
 * pistolotto. Rosso: il comando, l'exit code e la coda dell'output — cioè
 * quello che serve a rimetterci le mani senza aprire un terminale.
 */
/**
 * L'ESITO DI UNA BARRA, IN UNA PAROLA SOLA — e sono TRE, non due.
 *
 * `pass` misurato e verde · `fail` misurato e rosso · `unknown` NON misurato.
 * Il terzo non e' una sfumatura del secondo: «rosso» dice «il tuo codice e'
 * rotto, non approvare», «non misurato» dice «non lo sappiamo». Chi rivede
 * decide diversamente nei due casi, e chi ha consegnato pure.
 *
 * ── Perche' esiste ──────────────────────────────────────────────────────────
 * Il TESTO faceva gia' questa distinzione dal 12/08 («**Checks pre-review NON
 * MISURATI**»), e il suo test si chiudeva con «la parola conta piu' del codice
 * di stato». Si e' fermato li': `recordChecks` scriveva `ok ? "pass" : "fail"`,
 * quindi lo STATO — che e' quello che la card legge, perche' `checks_json` non
 * viaggia nel payload della lista (pesava 217 KB) — diceva rosso lo stesso.
 *
 * Misurato il 18/08 sul DB vivo: delle 15 card marcate `fail`, SEI erano solo
 * scadute. Il 40% delle bocciature accusava un codice sano.
 *
 * `expected` e' il numero di comandi DICHIARATI: se ne sono tornati meno,
 * qualcuno non e' arrivato in fondo e l'esito non e' misurato — non verde.
 * Senza questo parametro un elenco troppo corto e tutto verde direbbe `pass`.
 */
export function checksVerdict(runs: CheckRun[], expected?: number): "pass" | "fail" | "unknown" {
  if (!runs.length) return "unknown";
  const failed = runs.find((r) => !r.ok);
  if (!failed) return expected !== undefined && runs.length < expected ? "unknown" : "pass";
  // Un SOLO rosso vero basta a dire rosso, anche se altri sono scaduti: c'e' un
  // guasto misurato, e quello si guarda. Il verso opposto — un rosso nascosto
  // da un timeout — sarebbe il difetto.
  // A `spawnError` sits with `timedOut` and `notMeasured`: the command never
  // started at all (gone cwd, missing binary), so it measured nothing about
  // the delivery's code.
  return runs.some((r) => !r.ok && !r.timedOut && !r.notMeasured && !r.spawnError) ? "fail" : "unknown";
}

/** The merge group reruns the suite on main plus the card: only a queue known to be on skips the pre-check realign. */
export function queueSkipsRealign(queue: "on" | "off" | "unknown"): boolean {
  return queue === "on";
}

export const QUEUE_DELEGATED_NOTE = "**Entrata in review con la CI non misurata**: la merge queue è accesa su main, e il verdetto lo dà il gruppo di merge, che rifà la suite su main più questa card."; // allow-italian: board notes are written in Italian like every other service comment

/**
 * Whether an `unknown` bar can still enter review because the merge queue judges it.
 *
 * With the GitHub merge queue on, the merge group reruns the whole CI on main plus
 * the card (ci.yml `merge_group`), the same rule `integration-queue.ts` applies to
 * the integration measure. A CI evidence row that got no CI result in time measured
 * nothing about the code: bouncing it cost a median of hours (94 bounces in 48h).
 * Only that case passes: a measured red, a local command that timed out or never
 * started, a short list, or a queue we could not read keep today's behaviour.
 */
export function unmeasuredDelegatedToQueue(runs: CheckRun[], expected: number, queue: "on" | "off" | "unknown"): boolean {
  if (queue !== "on") return false;
  if (runs.length < expected) return false;
  if (checksVerdict(runs, expected) !== "unknown") return false;
  return runs.every((r) => r.ok || (isCiEvidenceCheck(r) && r.notMeasured === true && !r.spawnError));
}

/**
 * The line the CHAT shows inside the running `update_task` tool while the
 * checks grind. The card already says «2/5» (`checksProgress`); the chat did
 * not: the tool spun mute for the whole bar, and from the thread the topic
 * looked stuck: on 05/09/2026 the person asked three times why the topics were
 * still, while three card turns sat 20-60 minutes in that very wait. Names come from the declared
 * list, in execution order: passed, running, then queued. `done === null` is
 * the queue behind another card's run, before this card's own bar starts.
 */
export function formatChecksWait(args: {
  done: number | null;
  total: number;
  /** The DECLARED rows, not just their names: the line has to say who is
   *  measuring, and only the command tells a local check from a CI one. */
  checks: readonly { name: string; cmd: string }[];
  elapsedMs: number;
}): string {
  const mins = Math.floor(Math.max(0, args.elapsedMs) / 60_000);
  const secs = Math.floor((Math.max(0, args.elapsedMs) % 60_000) / 1000);
  const elapsed = mins ? `${mins}m${String(secs).padStart(2, "0")}s` : `${secs}s`;
  const names = args.checks.map((c) => c.name);
  // WHO IS MEASURING CHANGES HALFWAY THROUGH THE BAR. The board's gate runs the
  // local commands; a `github-ci:` row runs nothing here and waits for the pull
  // request CI — about fifteen minutes on a normal run. Saying "the board's
  // gate" there names the wrong machine to whoever reads the thread and wonders
  // why nothing on this Mac is busy.
  const footerLocal = "È il cancello della board che misura, non l'agente: a verde la card passa in review da sola, a rosso torna qui con l'output.";
  const footerCi = "È la CI della pull request che misura, non l'agente e nemmeno questa macchina: a verde la card passa in review da sola, a rosso torna qui con l'output.";
  if (args.done === null) {
    return `Check pre-review in coda dietro un'altra card (${elapsed}): la barra parte appena si libera un posto. ${footerLocal}`;
  }
  const done = Math.max(0, Math.min(args.done, args.total));
  const running = args.checks[done];
  const footer = running && isCiEvidenceCheck(running) ? footerCi : footerLocal;
  const parts = [`Check pre-review ${done}/${args.total} (${elapsed})`];
  const passed = names.slice(0, done);
  const current = names[done];
  const queued = names.slice(done + 1);
  if (passed.length) parts.push(`verdi: ${passed.join(", ")}`);
  if (current) parts.push(`in corso: ${current}`);
  if (queued.length) parts.push(`poi: ${queued.join(", ")}`);
  return `${parts.join(" · ")}. ${footer}`;
}

/** What a red CI evidence row measured, in the words of the card. */
function ciRedWhy(row: CheckRun): string {
  // The row read a SLICE of the run and that slice was green; what is red is the
  // run itself, elsewhere (KANBAN-86). Saying "e2e rossi" here would send whoever
  // reads it looking at four green shards.
  if (row.ciRunRed) return `la CI della PR è rossa fuori da questa riga (${row.ciRunRed})`;
  if (row.cmd.trim() === GATES_CI_CHECK.cmd) {
    const failedSteps = Object.values(GATES_STEPS).filter((name) => row.tail.includes(`${name} failure`));
    return failedSteps.length
      ? `passo rosso sulla CI della PR: ${failedSteps.join(", ")}`
      : "il job gates è rosso sulla CI della PR";
  }
  return row.cmd.trim() === UNIT_CI_CHECK.cmd ? "test unit rossi sulla CI della PR" : "e2e rossi sulla CI della PR";
}

/**
 * The row a red verdict is named after: the first REAL red, else the first row
 * that is not green.
 *
 * It was the first row that is not green, and the CI rows put that one first
 * when the round stops at a red: `unit-ci` comes before `e2e-ci` and is closed
 * NOT MEASURED with "the round stopped at the first red (e2e-ci)". The card
 * then went back to its agent saying «NON MISURATI ... Non e' un rosso del
 * codice» with the log of the row that measured nothing, while the red that
 * sent it back was two lines below without its log (348dc136 on 18/11/2026,
 * 98867792 on 17/11/2026).
 */
function headlineFailure(runs: CheckRun[]): CheckRun | undefined {
  return runs.find((r) => !r.ok && !r.notMeasured && !r.timedOut && !r.spawnError) ?? runs.find((r) => !r.ok);
}

/** Why a skipped row measured nothing, in the card's words. */
const skipWhy = (r: CheckRun): string => (r.deferredToQueue ? "gira nel gruppo di merge" : "nessun commit proprio");

export function formatChecksComment(runs: CheckRun[], opts?: { commit?: string | null }): string {
  if (!runs.length) return "Checks pre-review: nessun comando dichiarato.";
  const failed = headlineFailure(runs);
  const where = opts?.commit ? ` su \`${opts.commit.slice(0, 8)}\`` : "";
  // The run time is the command's own; the queue for a gate slot is named
  // apart, so a slow verdict points at the machine and not at the code.
  const line = (r: CheckRun) => {
    // SKIPPED is not a measured pass: a time next to it would claim a run
    // that never happened (`ciSkipped`, no commit of its own beyond main).
    if (r.skipped) return `⤳ \`${r.name}\` (saltato: ${skipWhy(r)})`;
    const queued = r.queuedMs ?? 0;
    const run = fmtMs(Math.max(0, r.ms - queued));
    const parts = [run];
    if (queued > 0) parts.push(`dopo ${fmtMs(queued)} in coda per lo slot`);
    // The declared slowdown is named, otherwise a 30-minute green looks like a
    // cap nobody enforced instead of a plan the runner announced.
    if (r.slowdown) parts.push(`piano ridotto sotto carico, tetto x${r.slowdown.toFixed(1)}`);
    return `${r.ok ? "✓" : "✗"} \`${r.name}\` (${parts.join(", ")})`;
  };
  if (!failed) {
    return `**Checks pre-review verdi**${where}: ${runs.map(line).join(", ")}.`;
  }
  // Un comando SCADUTO non ha misurato niente, e chiamarlo «rosso» manda a
  // cercare un guasto che non c'è. Misurato il 12/08 su `b2a3e511`: cinque
  // cancelli verdi e `test:unit` fermato al tetto mentre cinque agenti
  // lavoravano — la suite da sola ne impiega tre o quattro. Il codice non
  // c'entrava: era piena la macchina.
  // NON MISURATO, e i due modi si dicono diversi: uno SCADUTO ha girato e non e'
  // arrivato in fondo, un cancello che non parte non ha guardato niente. Mandare
  // «rilancia quando c'e' meno traffico» a chi ha un worktree senza dipendenze
  // sarebbe una caccia a un guasto che non esiste.
  // The CI evidence row (KANBAN-84) never starts a process: its reason is in the tail.
  const ci = isCiEvidenceCheck(failed);
  if (failed.notMeasured) {
    return [
      `**Checks pre-review NON MISURATI**${where}: \`${failed.name}\` ${ci ? "non ha un esito della CI per questo commit" : "non e' partito"}.`,
      runs.map(line).join("\n"),
      `Comando: \`${failed.cmd}\``,
      failed.tail ? "```\n" + failed.tail + "\n```" : "(nessun output)",
      ci ? "Non e' un rosso del codice: il motivo e' qui sopra, e la card resta fuori dalla review finche' la CI non da' un esito."
        : "Non e' un fallimento del codice: e' un cancello che non ha potuto guardare. " +
        "Quasi sempre e' un worktree senza le dipendenze del client (`cd client && bun install`).",
    ].join("\n\n");
  }
  // A command that never STARTED at all (gone checkout, missing binary)
  // measured nothing about the code: calling it red would send someone
  // hunting for a bug that is not there. The red-bounce reads `checksVerdict`,
  // not this text: the card stays out of the counted rounds until there is a
  // real checkout to measure on.
  if (!ci && failed.spawnError) {
    return [
      `**Checks pre-review NON MISURATI**${where}: \`${failed.name}\` non è partito (${failed.spawnError}).`,
      runs.map(line).join("\n"),
      `Comando: \`${failed.cmd}\``,
      failed.tail ? "```\n" + failed.tail + "\n```" : "(nessun output)",
      "Non è un fallimento del codice: il comando non è nemmeno partito, quasi sempre perché il checkout su cui misura è sparito. " +
        "Non serve rimettere mano al codice: la prossima misura riparte da un checkout nuovo.",
    ].join("\n\n");
  }
  if (checksVerdict(runs) === "unknown") {
    return [
      `**Checks pre-review NON MISURATI**${where}: \`${failed.name}\` è stato fermato oltre il tempo massimo.`,
      runs.map(line).join("\n"),
      `Comando: \`${failed.cmd}\``,
      failed.tail ? "```\n" + failed.tail + "\n```" : "(nessun output)",
      "Non è un fallimento: è un comando che non è arrivato in fondo, quasi sempre perché la macchina era carica. " +
        "Rimetti il task in review quando c'è meno traffico, oppure fallo girare a mano e allega l'esito.",
    ].join("\n\n");
  }
  const why = ci ? ciRedWhy(failed) : `exit ${failed.code}`;
  return [
    `**Checks pre-review ROSSI**${where}: \`${failed.name}\` ${why}.`,
    runs.map(line).join("\n"),
    `Comando: \`${failed.cmd}\``,
    failed.tail ? "```\n" + failed.tail + "\n```" : "(nessun output)",
    "Sistemalo, committa sul tuo branch e rimetti il task in review: finché è rosso la consegna non è guardabile.",
  ].join("\n\n");
}

/**
 * The compact row persisted in the task conversation. Full commands and logs
 * stay in checks_json for the expandable decision panel; the agent still gets
 * formatChecksComment so it can act on the failure.
 */
export function formatChecksThreadSummary(runs: CheckRun[], _opts?: { commit?: string | null }): string {
  const failed = headlineFailure(runs);
  if (!failed) {
    return checksSummaryGreen(runs.filter((r) => r.skipped).map((r) => ({ name: r.name, why: skipWhy(r) })));
  }
  const position = runs.indexOf(failed) + 1;
  const check = failed.name !== failed.cmd && failed.name.length <= 64 ? `«${failed.name}»` : `check ${position}`;
  const ci = isCiEvidenceCheck(failed);
  if (failed.notMeasured) return `Checks pre-review non misurati: ${check} ${ci ? "non ha un esito della CI per questo commit" : "non è partito"}.`;
  if (!ci && failed.spawnError) return `Checks pre-review non misurati: ${check} non è partito (checkout sparito).`;
  if (checksVerdict(runs) === "unknown") {
    return `Checks pre-review non misurati: ${check} è scaduto.`;
  }
  const why = ci ? ciRedWhy(failed) : `exit ${failed.code}`;
  return `${DELIVERY_STOPPED_NOTE}: ${check} ${why}. Apri i dettagli dei check per comando e log.`;
}

/**
 * The fast static guards a delivery runs before anything slow or public. The
 * command list lives in the `gates:fast` script of package.json, which CI runs
 * as well: this is the only place the server names it, never the guards.
 */
export const FAST_GATES_CHECK: ReviewCheck = { name: "gates:fast", cmd: "bun run gates:fast" };

/**
 * A new requirement appended to a shared spec.md passes the fast gates and is
 * refused by CI as an overlap. The guard has to run in the pre-review round
 * itself: `gates:deliver` carries it too, but a delivery that ran only
 * `gates:fast` never reaches it.
 */
export const SPEC_APPEND_CHECK: ReviewCheck = { name: "check:spec-append", cmd: "bun run check:spec-append --base origin/main" };

/** The checks the round adds ahead of the declared ones, for what this checkout declares. */
export function ownReviewChecks(cwd: string): ReviewCheck[] {
  return [
    ...(hasScript(cwd, "gates:fast") ? [FAST_GATES_CHECK] : []),
    ...(hasScript(cwd, "check:spec-append") ? [SPEC_APPEND_CHECK] : []),
  ];
}

/** Does this checkout declare the package.json script `name`? Other projects do not. */
export function hasScript(cwd: string, name: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8")) as { scripts?: Record<string, string> };
    return typeof pkg.scripts?.[name] === "string";
  } catch {
    return false;
  }
}

/**
 * The unit tests of the files a delivery touched, run on the machine that runs
 * the pre-review (CI runs on Linux only: a test written on another OS and never
 * run, or a path limit of this OS, shows up here and nowhere else). The server
 * never names a test or a selector: the project declares the script, which
 * picks the tests from its own diff, and a project without it is measured as
 * before. Never the whole suite: that stays with the CI.
 */
export const TOUCHED_TESTS_CHECK: ReviewCheck = { name: "test:touched:review", cmd: "bun run test:touched:review" };

/** Does this checkout declare the touched-tests script? */
export function hasTouchedTests(cwd: string): boolean {
  return hasScript(cwd, TOUCHED_TESTS_CHECK.name);
}

/** Changed paths that only a macOS-specific build or launcher reads: the CI
 *  reader runs on Linux and never exercises them, so a swap fallback to its
 *  verdict would be a false green for exactly these files. */
const MAC_ONLY_DIFF_PATTERNS: readonly RegExp[] = [/^desktop-tauri\//, /(^|\/)launchd(\/|[._-])/, /(^|\/)darwin(\/|[._-])/];

/** True when every changed path (against `base`) matches a macOS-only pattern.
 *  An empty or unreadable diff is NOT mac-only: with nothing to go on, the
 *  safer read is "ordinary diff, the swap fallback may apply". */
export function isMacOnlyDiff(cwd: string, base: readonly string[] = ["origin/main", "main"]): boolean {
  let files: readonly string[] = [];
  for (const ref of base) {
    try {
      const diff = Bun.spawnSync(["git", "diff", "--name-only", `${ref}...HEAD`], { cwd, timeout: 5000 });
      if (diff.exitCode === 0) { files = diff.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean); break; }
    } catch { /* try the next base */ }
  }
  return files.length > 0 && files.every((f) => MAC_ONLY_DIFF_PATTERNS.some((p) => p.test(f)));
}
