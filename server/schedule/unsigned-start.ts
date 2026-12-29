/**
 * A scheduled job that starts without the person's signature (`agentJobs: "auto"`, PERSON-SIG-16) goes
 * through the same two controls as a `run_command` of its author (PERMPOL-08):
 *  - before it is switched on, the fixed refusals and the permission policy judge it. What a rule or the
 *    reviewer refuses does not start; what they would show to the person waits for the person;
 *  - every time it starts, the fixed refusals look again (a branch or a folder moves between two runs), and
 *    the start stops when the action is not the one judged or the policy got stricter since.
 *
 * An agent job runs a chat, whose own permission channel asks for each command: here it only carries the
 * policy its chat may not exceed.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { PRODUCTION_CHECKOUT_ROOT } from "../lib/live-checkout-branch-guard";
import { effectivePolicyForTopic, globalPermissionPolicy, isPermissionPolicy, permissionRulesForPath, policyLooseness, projectDefaultPolicy, projectForPath, type PermissionPolicy } from "../lib/permission-policy";
import { fixedRefusal, reviewPermission, RUN_COMMAND_TOOL, type ReviewVerdict } from "../lib/permission-reviewer";
import { normalizeCommandAction } from "./command-spec";
import type { CommandJobAction, JobAction } from "./store";

/** The part of a job that decides what runs and where. */
export interface StartSubject {
  action: JobAction;
  projectId: string | null;
  /** The directory of that project, or null. */
  projectPath: string | null;
}

export interface StartVerdict {
  verdict: ReviewVerdict;
  /** One line: the agent reads it on a deny, the person on a flag. */
  reason: string;
  policy: PermissionPolicy;
  digest: string;
}

export interface StartJudgeOptions {
  /** Injected by the test: the reviewer's model call. */
  reviewAsk?: (prompt: string) => Promise<string>;
  /** Injected by the test: the checkout the server runs from. */
  productionRoot?: string;
}

/** Written by a request without the signature and judged by nobody: it does not start. */
export const UNJUDGED_START = "{}";

const digestOf = ({ action, projectId }: Pick<StartSubject, "action" | "projectId">): string =>
  createHash("sha256").update(JSON.stringify([projectId, action.kind === "command" ? normalizeCommandAction(action) : action])).digest("hex");

export const verdictAllows = (verdict: StartVerdict | undefined, subject: Pick<StartSubject, "action" | "projectId">): verdict is StartVerdict =>
  verdict?.verdict === "allow" && verdict.digest === digestOf(subject);

export const startRecord = ({ policy, digest }: StartVerdict): string => JSON.stringify({ policy, digest });

const mostStrict = (policies: readonly PermissionPolicy[]): PermissionPolicy =>
  policies.reduce((a, b) => (policyLooseness(b) < policyLooseness(a) ? b : a));

const realPath = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/**
 * Every spelling a folder has among the projects: as named, with `..` and links followed, and under each project
 * whose own path leads to the same place. Only those some project owns; the path itself when none does.
 */
function spellingsOf(db: Database, path: string): string[] {
  const real = realPath(path);
  let projects: Array<{ path: string }> = [];
  try { projects = db.query("SELECT path FROM projects WHERE archived = 0").all() as Array<{ path: string }>; } catch { /* no projects table: only the default counts */ }
  const under = projects.flatMap((project) => {
    const base = realPath(project.path);
    return real === base || real.startsWith(`${base}/`) ? [project.path.replace(/\/+$/, "") + real.slice(base.length)] : [];
  });
  const owned = [...new Set([resolve(path), real, ...under])].filter((spelling) => projectForPath(db, spelling) !== null);
  return owned.length ? owned : [real];
}

/** The folders the job touches: its project and the one it names. */
const placesOf = (db: Database, { action, projectPath }: StartSubject): string[] =>
  [projectPath, action.kind === "command" ? action.cwd : null].flatMap((path) => (path ? spellingsOf(db, path) : []));

/** The policy of those places, whichever holds more control. */
const placePolicy = (db: Database, subject: StartSubject): PermissionPolicy => {
  const places = placesOf(db, subject);
  return places.length ? mostStrict(places.map((path) => projectDefaultPolicy(db, path))) : globalPermissionPolicy(db);
};

const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
const SHELL = /^(ba|z|da|k)?sh$/;

/** The job as the shell lines the rules read: the command with its variables, then what a shell gets on its stdin. */
function linesOf(action: CommandJobAction): string[] {
  const { argv, env, stdin } = action;
  const lines = [[...Object.entries(env ?? {}).map(([name, value]) => `${name}=${quoted(value)}`), ...argv.map(quoted)].join(" ")];
  if (stdin && argv.some((word) => SHELL.test(basename(word)))) lines.push(stdin);
  return lines;
}

function fixedRefusalOf(action: CommandJobAction, cwd: string, policy: PermissionPolicy, productionRoot = PRODUCTION_CHECKOUT_ROOT): string | null {
  for (const command of linesOf(action)) {
    const refusal = fixedRefusal(
      { toolName: RUN_COMMAND_TOOL, input: { command }, cwd, scope: { productionRoot } },
      { free: policy === "yolo", reviewed: policy === "review" },
    );
    if (refusal) return `scheduled command refused by a fixed rule: ${refusal}`;
  }
  return null;
}

/** May this job start without the person? `author`: the policy of the chat that asks, when it is known. */
export async function judgeUnsignedStart(db: Database, subject: StartSubject, author: PermissionPolicy | null, options: StartJudgeOptions = {}): Promise<StartVerdict> {
  const policy = mostStrict([placePolicy(db, subject), ...(author ? [author] : [])]);
  const say = (verdict: ReviewVerdict, reason: string): StartVerdict => ({ verdict, reason, policy, digest: digestOf(subject) });
  const { action, projectPath } = subject;
  // Its steps are not judged one by one here: a workflow made without the person waits for them.
  if (action.kind === "workflow") return say("flag", "a workflow waits for the person to switch it on");
  if (action.kind !== "command") return say("allow", "its chat asks for each command");
  const cwd = action.cwd ?? projectPath;
  if (!cwd) return say("deny", "the command has no directory");
  const refusal = fixedRefusalOf(action, cwd, policy, options.productionRoot);
  if (refusal) return say("deny", refusal);
  if (policy === "ask") return say("flag", "the permission policy here asks the person for every command");
  if (policy !== "review") return say("allow", "no reviewer sits under this policy");
  const reviewed = await reviewPermission({
    toolName: RUN_COMMAND_TOOL,
    input: { command: linesOf(action)[0], ...(action.stdin ? { stdin: action.stdin } : {}) },
    cwd,
    scope: { productionRoot: options.productionRoot ?? PRODUCTION_CHECKOUT_ROOT },
    projectRules: [...new Set(placesOf(db, subject).map((path) => permissionRulesForPath(db, path)))].filter(Boolean).join("\n"),
    // Text on stdin is no part of the line a closed list of reads can vouch for.
    newShellIn: cwd === projectPath && !action.stdin ? "agent-folder" : "elsewhere",
  }, options.reviewAsk ? { ask: options.reviewAsk } : {});
  return say(reviewed.verdict, `the reviewer: ${reviewed.reason}`);
}

function readRecord(text: string): { policy?: PermissionPolicy; digest?: string } {
  try {
    const { policy, digest } = JSON.parse(text) as { policy?: unknown; digest?: unknown };
    return { ...(isPermissionPolicy(policy) ? { policy } : {}), ...(typeof digest === "string" ? { digest } : {}) };
  } catch { return {}; }
}

/** Why a command job may not start now, or null. A job the person let start is not looked at. */
export function commandStartRefusal(db: Database, unsignedStart: string | null, subject: StartSubject & { action: CommandJobAction }, cwd: string, productionRoot?: string): string | null {
  if (unsignedStart === null) return null;
  const { policy, digest } = readRecord(unsignedStart);
  if (!policy || digest !== digestOf(subject)) return "Not started: the command changed without the person's signature and nobody judged it.";
  if (policyLooseness(placePolicy(db, subject)) < policyLooseness(policy)) return "Not started: the permission policy is stricter than when the job was switched on. The person can switch it on again.";
  return fixedRefusalOf(subject.action, cwd, policy, productionRoot);
}

/** Is this chat looser than the judgement its job starts under? Then the turn needs a chat of its own (PERMPOL-08). */
export function chatIsLooser(db: Database, unsignedStart: string | null, sessionKey: string): boolean {
  if (unsignedStart === null) return false;
  try {
    const row = db.query("SELECT permission_policy, project_path FROM topics WHERE session_key = ?").get(sessionKey) as { permission_policy: string | null; project_path: string | null } | null;
    return !!row && policyLooseness(effectivePolicyForTopic(db, row)) > policyLooseness(readRecord(unsignedStart).policy ?? "ask");
  } catch { return true; }
}

/** What the chat of an agent job started without the person is pinned to, or null when its own place is already as strict. */
export function agentChatPin(db: Database, unsignedStart: string | null, projectPath: string | null): PermissionPolicy | null {
  if (unsignedStart === null) return null;
  const policy = readRecord(unsignedStart).policy ?? "ask";
  return policyLooseness(policy) < policyLooseness(projectDefaultPolicy(db, projectPath)) ? policy : null;
}
