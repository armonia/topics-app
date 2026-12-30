/**
 * THE CI OF MAIN, WATCHED FOR WHAT NO CARD OWNS.
 *
 * The `after` rule of the CI phase measures what a card landed, and sends the red back to that card. A commit
 * that reached main without one (a chat that pushed, a hand-made fix, «Landa e pubblica», a card dragged to
 * Done) has nobody to send a red to: the push CI of main goes red and the board says nothing. Measured on
 * 16-17/11: main stayed red for hours on two such commits, and a chat archived before the red cannot be woken
 * (it is what the work launched before the archive is, PR #1195).
 *
 * So the board looks at main itself: the newest commit of main whose push CI has an answer. Green: nothing.
 * Red: if a card of the `after` rule is already on it, that card is told by its own measure; otherwise ONE
 * card is opened for the sha, and the dispatcher takes it like any other. Pending: ask again next sweep.
 *
 * Pure on purpose: git, GitHub and the board are the caller's (`MainCiPort`, `MainCiWatchDeps`).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_CONFIG_PATH, conditionalApi, githubPort, spawnCapped } from "./ci-evidence";
import { runGit } from "../lib/run-git";
import { CI_STATE_FETCH } from "./ci-queue-red-hold";
import { alarms, MAX_AGE_DAYS, MAX_HOLD_HOURS, parseState, queueAlarms, RELEASE_AFTER_GREENS, type QueueRed, type RunnerKind } from "../../shared/ci-quarantine";
import { newestClaudeId } from "../providers/native/model-catalog";

export type MainCiState = "pass" | "fail" | "pending" | "none";

export interface MainCiVerdict {
  state: MainCiState;
  /** The jobs that failed, by name. */
  failed: string[];
  /** The run the verdict is read from. */
  url: string | null;
  /**
   * The failing `<testcase>`s of the unit suite's own JUnit report (`classname > name`), when the
   * push run has one. Absent = no report for this run (an older run, a non-push event, the artifact
   * expired): callers fall back to `failed`, the job names, which conflate every test in the job.
   */
  failedTests?: string[];
}

/** The unit suite's own JUnit artifact, named and shaped by `.github/workflows/ci.yml`. */
const JUNIT_ARTIFACT_NAME = "specflow-unit-junit";
const JUNIT_FILE_NAME = "bun-junit.xml";

/** The failing `<testcase>`s of a JUnit XML report, as `classname > name` (or bare `name` with none). */
export function failingTestNames(xml: string): string[] {
  const names: string[] = [];
  const testCasePattern = /<testcase\b([^>]*)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = testCasePattern.exec(xml))) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    if (!/<failure\b|<error\b/.test(body)) continue;
    const cls = /\bclassname="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const name = /\bname="([^"]*)"/.exec(attrs)?.[1] ?? "";
    names.push(cls ? `${cls} > ${name}` : name);
  }
  return names;
}

/**
 * The failing test names of a push run's own JUnit artifact, best-effort: `null` on anything short of
 * the file in hand (no `gh`, no artifact for this run, a report that did not parse). A caller comparing
 * `null` against `null` learns nothing and falls back to job names — which is the point, not a bug to
 * guard against here.
 */
async function junitFailuresOf(repoPath: string, runId: string): Promise<string[] | null> {
  const dir = mkdtempSync(join(tmpdir(), "main-ci-junit-"));
  try {
    const r = await spawnCapped(["gh", "run", "download", runId, "-n", JUNIT_ARTIFACT_NAME, "-D", dir], repoPath);
    if (r.code !== 0) return null;
    return failingTestNames(readFileSync(join(dir, JUNIT_FILE_NAME), "utf8"));
  } catch {
    return null;
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

export interface MainCiCommit { sha: string; subject: string; /** Unix seconds. */ at: number }

/** What the watch needs to know about one repository's main. */
export interface MainCiPort {
  /** The latest commits of main, first-parent, newest first. */
  recent(): Promise<MainCiCommit[]>;
  /** What the CI of the PUSH of `sha` said. */
  verdict(sha: string): Promise<MainCiVerdict>;
  /** `commit` came into main with `sha` and not before: that push is the one that carried it. */
  entersAt(commit: string, sha: string): Promise<boolean>;
  /** The CI quarantine state (`quarantine.json` on the `ci-state` branch), null when there is none. */
  quarantine?(): Promise<string | null>;
  /** The last e2e nightly's outcome (`nightly-red.json` on `ci-state`), null when there is none. */
  nightly?(): Promise<string | null>;
}

export interface MainCiWatchDeps {
  port: MainCiPort;
  /** A card of the `after` rule is working on this red already. */
  owned(sha: string, port: MainCiPort): Promise<boolean>;
  /** Opens the card for `sha`; `false` = one exists already (the key is the sha, archived or done included). */
  open(commit: MainCiCommit, verdict: MainCiVerdict): boolean;
  now?: () => number;
}

export type MainCiOutcome = "no-ci" | "pending" | "green" | "owned" | "exists" | "opened";

/** A commit this young may simply not have its run listed yet: that is "pending", not "no CI". */
export const RUN_APPEARS_WITHIN_S = 10 * 60;

/** Looks at the newest commit of main that has an answer; acts only on a red. */
export async function watchMainCi(deps: MainCiWatchDeps): Promise<MainCiOutcome> {
  const now = (deps.now ?? Date.now)() / 1000;
  const commits = await deps.port.recent();
  for (const c of commits) {
    const v = await deps.port.verdict(c.sha);
    if (v.state === "pending") return "pending";
    if (v.state === "none") {
      if (now - c.at < RUN_APPEARS_WITHIN_S) return "pending";
      continue; // no CI ran for this commit (a change the workflow skips): the one before it speaks
    }
    if (v.state === "pass") return "green";
    if (await deps.owned(c.sha, deps.port)) return "owned";
    return deps.open(c, v) ? "opened" : "exists";
  }
  return "no-ci";
}

/**
 * Why a land must wait: the newest commit of main that has an answer is red. A land on a red main proves nothing
 * (its own CI inherits the red) and every card in review then inherits it too. Pending, unknown and no-CI never
 * stop a land: a guess is not a refusal. Null = go ahead.
 */
export async function mainRedStop(port: MainCiPort, nowMs: number = Date.now()): Promise<string | null> {
  const commits = await port.recent();
  for (const c of commits) {
    const v = await port.verdict(c.sha);
    if (v.state === "pending") return null;
    if (v.state === "none") {
      if (nowMs / 1000 - c.at < RUN_APPEARS_WITHIN_S) return null;
      continue;
    }
    if (v.state === "pass") return null;
    const jobs = v.failed.length ? ` (${v.failed.join(", ")})` : "";
    return `the CI of main is red on ${c.sha.slice(0, 8)}${jobs}: landing on a red main proves nothing, so the land waits for the repair${v.url ? ` (${v.url})` : ""}`;
  }
  return null;
}

/** The model every red-main card runs on: the repair is a recipe, not research. The newest Sonnet served, read when the card is born. */
export function mainRedModel(): string {
  return newestClaudeId("sonnet");
}

/** The run id at the end of a GitHub run URL, or a placeholder when the URL has none. */
const runId = (url: string): string => /\/runs\/(\d+)/.exec(url)?.[1] ?? "<id>";

/** The failing jobs and the run, as the card reads them. */
export function describeMainRed(c: MainCiCommit, v: MainCiVerdict): string {
  return [
    `La CI del push su main è rossa sul commit \`${c.sha}\` («${c.subject}»).`,
    v.failed.length ? `Job rossi: ${v.failed.map((n) => `\`${n}\``).join(", ")}.` : "Nessun job rosso nominato: apri il run.",
    v.url ? `Run: ${v.url}` : "",
    "Nessuna card atterrata ha questo commit sotto la sua misura: è arrivato su main da una chat o a mano. " +
      "Ricetta fissa, parti da qui senza esplorare: " +
      "1) `git fetch origin main` e `git merge --ff-only origin/main` nel tuo worktree; " +
      (v.url ? `2) il log del run rosso: \`gh run view ${runId(v.url)} --log-failed\`; ` : "2) il log del run rosso: `gh run view <id> --log-failed`; ") +
      "3) ripara IN AVANTI con un commit nuovo su main (niente revert, niente force), " +
      "consegna e la card si chiude con la CI verde.",
  ].filter(Boolean).join("\n\n");
}

/** The title says what is red and where, in words. */
export const mainRedTitle = (sha: string): string => `CI rossa su main dopo ${sha.slice(0, 8)}: riparare`;

/** The dedupe key of a sha: a second sweep finds the card it opened. */
export const mainRedKey = (projectId: string, sha: string): string => `main-ci-red:${projectId}:${sha}`;

/** One card the board owes the CI quarantine: a file that stopped blocking, or the cap crossed. */
export interface QuarantineCard { key: string; title: string; description: string; bar: string; /** What dedupes it across entries; the key when absent. */ fingerprint?: string }

/** How long a quarantined red may wait for its repair before the cap alarm says so. */
const deadlineOf = (since: string): string => new Date(Date.parse(since) + MAX_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);

const RUNNERS_OF: Record<RunnerKind, string> = { "self-hosted": "sui runner nostri", "github-hosted": "sui runner di GitHub", pc: "sui runner del PC" };

/** The repair card of a red the merge queue saw on independent pull requests: one per test. */
function queueRedCard(projectId: string, q: QueueRed): QuarantineCard {
  return {
    key: `ci-queue-red:${projectId}:${q.id}:${q.since}`,
    fingerprint: `ci-queue-red:${projectId}:${q.id}`,
    title: `Riparare il rosso della merge queue: ${q.id.split("/").pop()}`,
    description: [
      `\`${q.id}\` è rosso nella merge queue su PR indipendenti che non lo toccano. PR colpite: ${q.prs.map((n) => `#${n}`).join(", ")}.`,
      q.onlyOn ? `**Cade solo su un tipo di runner:** nei gruppi letti è rosso solo ${RUNNERS_OF[q.onlyOn]}.` : "È rosso su tipi di runner diversi.",
      `Runner: ${q.runners.join(", ")}.`,
      "Non è ripetuto né risparmiato: blocca ancora. Le card colpite restano approvate e le loro PR rientrano in coda quando questa card è chiusa con la cura su main.",
      `Run: ${q.url}`,
      "Log del rosso:",
      "```",
      q.log.trim(),
      "```",
    ].join("\n\n"),
    bar: `La causa del rosso di \`${q.id}\` è rimossa (non ripetuta né saltata) e la cura è su main.`,
  };
}

/**
 * The cards the quarantine state asks for (scripts/ci-quarantine.ts): one per entry, keyed by id and
 * entry date (a file that leaves and comes back is a new red), and one per day while the cap is crossed.
 */
export function quarantineCards(projectId: string, stateText: string | null, now: Date = new Date()): QuarantineCard[] {
  const state = parseState(stateText);
  const cards: QuarantineCard[] = state.entries.map((e) => ({
    key: `ci-quarantine:${projectId}:${e.id}:${e.since}`,
    title: `Riparare il rosso messo in quarantena: ${e.id.split("/").pop()} (entro il ${deadlineOf(e.since)})`,
    description: [
      `\`${e.id}\` è in quarantena dal ${e.since.slice(0, 10)}: ${e.cause === "flaky" ? "rosso e poi verde sullo stesso commit di main (instabile)" : "rosso, verde e di nuovo rosso su commit di main che non lo toccano (intermittente)"}.`,
      `Proprietario: ${e.owner ?? "nessuno in CODEOWNERS, da assegnare"}.`,
      "Sulle PR gira con fino a 3 tentativi: rosso 3 volte su 3 blocca. Esce da sola dopo " +
        `${RELEASE_AFTER_GREENS} run verdi di fila su main (anche quella giornaliera); oltre il ${deadlineOf(e.since)} la CI di main diventa rossa.`,
      e.run ? `Run: ${e.run} (commit \`${e.sha.slice(0, 10)}\`)` : "",
      "Log del rosso:",
      "```",
      e.log.trim(),
      "```",
    ].filter(Boolean).join("\n\n"),
    bar: `\`${e.id}\` verde in modo stabile: la causa del rosso è rimossa e il file esce dalla quarantena.`,
  }));
  cards.push(...(state.queue ?? []).map((q) => queueRedCard(projectId, q)));
  cards.push(...queueAlarms(state, now).map((a) => ({
    key: `ci-queue-red-stuck:${projectId}:${a.id}:${a.since}`,
    title: `Merge queue ferma da oltre ${MAX_HOLD_HOURS} ore: ${a.id.split("/").pop()}`,
    description: `${a.text}. Le PR che hanno aspettato ${MAX_HOLD_HOURS} ore tornano giudicate come le altre. Guarda perché la cura non avanza: la sua card, la sua PR, il suo gruppo di merge.`,
    bar: `La cura di \`${a.id}\` è su main, o una persona ha deciso cosa fare del rosso.`,
  })));
  const list = alarms(state, now);
  if (list.length) {
    cards.push({
      key: `ci-quarantine-alarm:${projectId}:${now.toISOString().slice(0, 10)}`,
      title: "Quarantena della CI oltre il tetto: riparare i rossi nascosti",
      description: list.map((a) => `- ${a}`).join("\n"),
      bar: "Nessun allarme da `bun run scripts/ci-quarantine.ts alarms` sullo stato del ramo ci-state.",
    });
  }
  return cards;
}

/** The real port: git for the commits, `gh` for the push runs of ci.yml. */
export function realMainCiPort(repoPath: string): MainCiPort {
  const git = (args: string[]) => runGit(repoPath, args, { timeoutMs: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });
  let repoName: string | null = null;
  const repo = async (): Promise<string | null> => {
    if (repoName) return repoName;
    const got = await githubPort().repo(repoPath);
    repoName = got.ok ? got.value : null;
    return repoName;
  };
  const api = async (path: string): Promise<unknown | null> => {
    const r = await conditionalApi(path, repoPath); // 304s are free on the shared REST quota
    if (r.code !== 0) return null;
    try { return JSON.parse(r.out); } catch { return null; }
  };
  const ciStateFile = async (file: string): Promise<string | null> => {
    const fetched = await git(["fetch", "--quiet", "origin", CI_STATE_FETCH]);
    if (fetched.code !== 0) return null;
    const r = await git(["show", `origin/ci-state:${file}`]);
    return r.code === 0 ? r.stdout : null;
  };
  return {
    async recent() {
      await git(["fetch", "--quiet", "origin", "main"]); // a failed fetch reads the copy this machine has: stale, never wrong
      const r = await git(["log", "--first-parent", "-n", "10", "--since=24 hours ago", "--format=%H%x09%ct%x09%s", "origin/main"]);
      if (r.code !== 0) return [];
      return r.stdout.split("\n").filter(Boolean).map((l) => {
        const [sha = "", at = "0", ...subject] = l.split("\t");
        return { sha, at: Number(at) || 0, subject: subject.join("\t") };
      });
    },
    async verdict(sha) {
      const name = await repo();
      const none: MainCiVerdict = { state: "none", failed: [], url: null };
      if (!name) return { ...none, state: "pending" }; // GitHub unreachable: not an answer, ask again
      const listed = await api(`repos/${name}/actions/runs?head_sha=${sha}&event=push&branch=main&per_page=20`) as { workflow_runs?: Array<Record<string, unknown>> } | null;
      if (!listed) return { ...none, state: "pending" };
      const runs = (listed.workflow_runs ?? []).filter((r) => typeof r.path === "string"
        && (r.path === CI_CONFIG_PATH || r.path.startsWith(`${CI_CONFIG_PATH}@`)));
      const run = runs.reduce<Record<string, unknown> | null>((best, r) => (!best || Number(r.id) > Number(best.id) ? r : best), null);
      if (!run) return none;
      const url = typeof run.html_url === "string" ? run.html_url : null;
      if (run.status !== "completed") return { state: "pending", failed: [], url };
      if (run.conclusion === "success") return { state: "pass", failed: [], url };
      if (run.conclusion !== "failure" && run.conclusion !== "timed_out") return { state: "none", failed: [], url }; // cancelled or skipped: no verdict
      const jobs = await api(`repos/${name}/actions/runs/${String(run.id)}/jobs?filter=latest&per_page=100`) as { jobs?: Array<{ name?: string; conclusion?: string | null }> } | null;
      const failed = (jobs?.jobs ?? []).filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out").map((j) => String(j.name));
      const failedTests = await junitFailuresOf(repoPath, String(run.id));
      return { state: "fail", failed, url, ...(failedTests && failedTests.length ? { failedTests } : {}) };
    },
    quarantine: () => ciStateFile("quarantine.json"),
    nightly: () => ciStateFile("nightly-red.json"),
    async entersAt(commit, sha) {
      // Exit 1 is "no"; a commit this clone does not have (128) is "not this one" too: no card is held back by a guess.
      const inSha = await git(["merge-base", "--is-ancestor", commit, sha]);
      if (inSha.code !== 0) return false;
      const before = await git(["merge-base", "--is-ancestor", commit, `${sha}^1`]);
      return before.code === 1;
    },
  };
}
