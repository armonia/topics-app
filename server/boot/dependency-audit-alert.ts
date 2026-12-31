/**
 * The daily dependency audit workflow only fails on GitHub; nothing in the
 * server read it. This round asks GitHub for the workflow's latest finished
 * run: red opens one card on the security alerts board, green closes it.
 * The card is tied to the run id, so a card closed by hand never comes back
 * for the same red run. The board is a setting and the repo is derived from
 * that project's git remote (or `DEPENDENCY_AUDIT_REPO`); without either,
 * no call is made.
 */
import { SYSTEM_ASK_CLASS } from "../../shared/ask-class";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../types";
import { projectIdForPath } from "../../shared/board-base";
import { ALERT_KEY_PREFIX } from "../lib/machine-security-alerts";
import type { TaskService } from "../services/tasks-service-types";
import { githubGate } from "../../scripts/lib/git/github-gate";
import { serverGithubToken } from "../services/github-token";

export const DEPENDENCY_AUDIT_KEY = `${ALERT_KEY_PREFIX}dependency-audit`;
const EPISODE_SEP = "@";
const WORKFLOW_FILE = "dependency-audit.yml";
export const AUDIT_POLL_MS = 3_600_000;
/** Conclusions that say the audit itself did not run, not that it found something. */
const NOT_RUN = new Set(["timed_out", "startup_failure", "action_required", "neutral", "stale"]);

export interface AuditRun {
  id: number;
  /** `success`, `failure`, or one of the `NOT_RUN` conclusions. */
  conclusion: string;
  url: string;
}

export interface AuditSource {
  repo: string;
  workflow: string;
  /** Only runs of this branch count (the channels workflow also runs on pull requests). */
  branch?: string;
}

/** What one watched workflow says on the board when it is red. */
export interface AuditTopic {
  /** Alert key prefix of its cards. */
  key: string;
  redTitle: string;
  notRunTitle: string;
  what: string;
  bar: string;
}

export const DEPENDENCY_AUDIT_TOPIC: AuditTopic = {
  key: DEPENDENCY_AUDIT_KEY,
  redTitle: "Dependency audit is red: a new advisory",
  notRunTitle: "Dependency audit did not run: the CI job did not start",
  what: "The daily dependency audit",
  bar: "The next daily dependency audit run is green.",
};

export const CHANNELS_CI_FILE = "channels.yml";
export const CHANNELS_CI_TOPIC: AuditTopic = {
  key: `${ALERT_KEY_PREFIX}channels-ci`,
  redTitle: "Channels CI is red on main",
  notRunTitle: "Channels CI did not run on main: the CI job did not start",
  what: "The channels CI (Linux tests and the macOS wall tests)",
  bar: "The next channels CI run on main is green.",
};

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

/** `owner/name` out of a GitHub remote URL (ssh or https), or `null`. */
export function parseGithubRepo(url: string): string | null {
  return url.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/)?.[1] ?? null;
}

/** Repo and workflow of the board's project: explicit env wins, else its git remote and its workflow file. */
export async function resolveAuditSource(
  projectPath: string | null,
  file: string = WORKFLOW_FILE,
  opts: { branch?: string; envOverrides?: boolean } = { envOverrides: true },
): Promise<AuditSource | null> {
  const env = opts.envOverrides ? process.env : {};
  const workflowOnDisk = projectPath && existsSync(join(projectPath, ".github", "workflows", file)) ? file : null;
  const workflow = env.DEPENDENCY_AUDIT_WORKFLOW || workflowOnDisk;
  if (!workflow) return null;
  const repo = env.DEPENDENCY_AUDIT_REPO
    || (projectPath ? parseGithubRepo((await run("git", ["-C", projectPath, "remote", "get-url", "origin"])) ?? "") : null);
  return repo ? { repo, workflow, ...(opts.branch ? { branch: opts.branch } : {}) } : null;
}

async function githubToken(): Promise<string | null> {
  const ambient = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (ambient) return ambient;
  const held = serverGithubToken();
  if (!held) return (await run("gh", ["auth", "token"])) || null;
  const got = await held.get();
  return got && "token" in got ? got.token : null;
}

interface GithubRun { id: number; conclusion: string | null; html_url: string }

/** The newest run that says something: a cancelled or skipped run (a newer push cancels the nightly) is no verdict, the one before it still stands. */
export function pickVerdictRun(runs: GithubRun[]): AuditRun | null {
  const run = runs.find((r) => r.conclusion && r.conclusion !== "cancelled" && r.conclusion !== "skipped");
  return run?.conclusion ? { id: run.id, conclusion: run.conclusion, url: run.html_url } : null;
}

/**
 * The board setting may hold the board id the cards live under (`projectIdForPath`
 * of the project path) or the project's own id. Returns the board that receives
 * the cards and the project path to read the repo from, or `null` when no project matches.
 */
export function resolveAlertProject(db: AppContext["db"], ref: string | null): { id: string; path: string | null } | null {
  if (!ref) return null;
  const rows = db.query("SELECT id, path FROM projects").all() as Array<{ id: string; path: string | null }>;
  const row = rows.find((r) => r.id === ref) ?? rows.find((r) => r.path && projectIdForPath(r.path) === ref);
  if (!row) return null;
  return { id: row.path ? projectIdForPath(row.path) : row.id, path: row.path };
}

/** The `latestRun` of a round: resolves the board's project, then reads one workflow (optionally one branch). */
export function createLatestRun(
  db: AppContext["db"],
  ref: () => string | null,
  file?: string,
  opts?: { branch?: string },
  fetcher: (source: AuditSource) => Promise<AuditRun | null> = fetchLatestAuditRun,
): () => Promise<AuditRun | null> {
  return async () => {
    const source = await resolveAuditSource(resolveAlertProject(db, ref())?.path ?? null, file, opts ? { ...opts, envOverrides: !file } : undefined);
    return source ? fetcher(source) : null;
  };
}

/** The latest finished run, or `null` when there is none or GitHub did not answer (the reason is logged). */
export async function fetchLatestAuditRun(source: AuditSource, log: (msg: string) => void = console.warn): Promise<AuditRun | null> {
  try {
    await githubGate().acquire();
    const token = await githubToken();
    const res = await fetch(
      `https://api.github.com/repos/${source.repo}/actions/workflows/${source.workflow}/runs?status=completed&per_page=10${source.branch ? `&branch=${encodeURIComponent(source.branch)}&exclude_pull_requests=true` : ""}`,
      {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "topics", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.status === 401 && token) serverGithubToken()?.rejected(token);
    if (!res.ok) {
      log(`[dependency-audit] GitHub answered ${res.status} for ${source.repo}${token ? "" : " (no token: set GITHUB_TOKEN or sign in with gh)"}`);
      return null;
    }
    return pickVerdictRun(((await res.json()) as { workflow_runs?: GithubRun[] }).workflow_runs ?? []);
  } catch (err) {
    log(`[dependency-audit] could not read the audit run: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export interface AuditBoardDeps {
  db: AppContext["db"];
  svc: TaskService;
  broadcast: (event: { type: "task:updated"; projectId: string; task: unknown }) => void;
  /** The board that receives the cards (project id or board id); `null` = none. */
  projectId: () => string | null;
  latestRun: () => Promise<AuditRun | null>;
  /** Which workflow this round watches; default the dependency audit. */
  topic?: AuditTopic;
}

export function createDependencyAuditRound(deps: AuditBoardDeps) {
  const topic = deps.topic ?? DEPENDENCY_AUDIT_TOPIC;
  return async (): Promise<void> => {
    const projectId = resolveAlertProject(deps.db, deps.projectId())?.id;
    if (!projectId) return;
    const run = await deps.latestRun();
    if (!run) return; // no reading is not a green reading
    const keyOf = (id: number | string) => `${topic.key}${EPISODE_SEP}${id}`;
    const open = deps.db
      .query("SELECT id FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND archived = 0 AND status != 'done'")
      .get(projectId, `${topic.key}${EPISODE_SEP}%`) as { id: string } | null;

    if (run.conclusion !== "success") {
      if (open) return;
      // Closed by hand or by a fix: the same red run must not reopen it.
      const seen = deps.db.query("SELECT 1 FROM tasks WHERE project_id = ? AND claude_task_id = ?").get(projectId, keyOf(run.id));
      if (seen) return;
      const notRun = NOT_RUN.has(run.conclusion);
      const task = deps.svc.create({
        projectId, status: "review", createdBy: "cron:ci-watch", idempotencyKey: keyOf(run.id),
        // A card in review with a system ask counts as waiting for a person (shared/waits-on-person.ts), unlike a todo nobody reads.
        humanAsk: notRun ? topic.notRunTitle : topic.redTitle, humanAskClass: SYSTEM_ASK_CLASS,
        text: notRun ? topic.notRunTitle : topic.redTitle,
        description: notRun
          ? `${topic.what} ended as ${run.conclusion} without checking anything: ${run.url}\n\nThe card closes by itself when it is green again.`
          : `${topic.what} failed; the run says what: ${run.url}\n\nThe card closes by itself when it is green again.`,
        bar: topic.bar,
      });
      deps.broadcast({ type: "task:updated", projectId, task });
    } else if (open) {
      deps.svc.addComment({ taskId: open.id, author: "system", kind: "service", content: `Back to green: ${run.url}`, projectId });
      const task = deps.svc.update({ taskId: open.id, actor: "human", by: "system", projectId, patch: { status: "done" } });
      deps.broadcast({ type: "task:updated", projectId, task });
    }
  };
}
