// Claude's cloud as a NODE of the remote lane (KANBAN-76): a card with the «Cloud Claude»
// machine does not run here, it runs in a cloud session, and only the polling stays on this side.
// The lane (task-dispatcher-remote-node.ts) already does everything else: mirrors state and comments,
// plants the delivered branch, moves the card to review, requeues it after a restart.
// This file translates the four NodeDeps calls into those of the sessions API.

import type { CloudAccountRotation } from "./accounts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BundleResult, CreateRunBody, NodeRunComment, NodeRunReport } from "../../services/node-client";
import { CloudQuotaError, CloudWaitError, createCloudSlots, isQuotaRefusal, measureCloudSlots } from "./slots";
import { createAccountLoad } from "./account-load";
import { sessionPrompt } from "./session-prompt";
import { createRepoRefusals, type RepoRefusal } from "./repo-refusals";
import { CloudApi, CloudRepoAccessError, CloudSetupError, cloudApiIsReal, type CloudEvent, type CloudSource } from "./api";
import { isPermissionAsk } from "./events";
import { watchPush, type PushWatch } from "./push-refusal";
import { decideCloudPermission } from "./permission-policy";
import { runBounded } from "../../lib/bounded-spawn";
import { runGit } from "../../lib/run-git";
import { parseBridgeRequests, type ActionResult, type BridgeRequest } from "../../services/mac-bridge";
import { newestClaudeId } from "../native/model-catalog";

/**
 * The Mac bridge as the cloud node sees it (`services/mac-bridge.ts`): present only while it is on.
 * `launch` returns what joins the first message (the card's Mac files, the token, how to ask)
 * and the audit lines of the reads; `act` runs one closed action; `ownsMedia` says which local
 * files the lane may fetch back as attachments.
 */
export interface CloudBridge {
  launch(body: CreateRunBody): { section: string; notes: string[] };
  act(taskId: string, req: BridgeRequest): Promise<ActionResult>;
  ownsMedia(path: string): boolean;
  /** The run is over: the card's token stops working. */
  end?(taskId: string): void;
}

/** The base_url of the cloud's `machines` row: not an address, a placeholder. */
export const CLOUD_NODE_BASE_URL = "claude-cloud://";
export const CLOUD_NODE_HOST = "claude-cloud";
export const CLOUD_NODE_NAME = "Cloud Claude";
/** The lane refuses a node without a token: for the cloud, authentication is the Claude Code login. */
export const CLOUD_NODE_TOKEN = "claude-cloud";

export function isCloudBaseUrl(baseUrl: string | null | undefined): boolean {
  return !!baseUrl && baseUrl.startsWith(CLOUD_NODE_BASE_URL);
}

/** The newest id of each family (live list, `CLAUDE_NEWEST` as the floor): a release needs no edit here. */
const MODEL_ALIASES: Record<string, () => string> = {
  opus: () => newestClaudeId("opus"),
  sonnet: () => newestClaudeId("sonnet"),
  haiku: () => newestClaudeId("haiku"),
};
/** «claude-code:sonnet», «sonnet», «claude-sonnet-5-6» → full id; a non-Claude model → the newest Opus (quality first). */
export function cloudModelFor(selection: string | null | undefined): string {
  const raw = (selection ?? "").split(":").at(-1)!.trim().toLowerCase();
  const alias = MODEL_ALIASES[raw];
  if (alias) return alias();
  return raw.startsWith("claude-") ? raw : newestClaudeId("opus");
}

/**
 * Repositories a card works on besides its own: the cloud VM clones only what the launch lists,
 * so a card that cites one of them gets it as an extra source. The list is configuration
 * (`TOPICS_CLOUD_COMPANION_REPOS`, comma separated «owner/repo»), never names in the code; a repo
 * is cited by its slug or by its checkout path under `~/.claude/<name>`.
 */
export function companionSources(text: string, ownRepo: string | null, configured = process.env.TOPICS_CLOUD_COMPANION_REPOS ?? ""): CloudSource[] {
  const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return configured.split(",").map((r) => r.trim()).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r))
    .filter((repo) => {
      if (repo.toLowerCase() === ownRepo?.toLowerCase()) return false;
      const name = repo.split("/")[1];
      return new RegExp(`(?:${escape(repo)}|\\.claude\\/${escape(name)})(?![\\w.-])`, "i").test(text);
    })
    .map((repo) => ({ repo, revision: "main" }));
}

/**
 * «git@github.com:o/r.git», «https://github.com/o/r», «ssh://git@ssh.github.com:443/o/r.git»,
 * ssh alias «git@github.com-work:o/r» → «o/r». Any other host → null: the host is
 * compared whole, never as a substring (notgithub.com, github.com.evil.example, a local
 * path with «github.com» inside are other repos).
 */
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/**
 * An ssh alias («github.com-work») is GitHub only if ~/.ssh/config takes it there: that is told by
 * `ssh -G`, which resolves without connecting. The name alone proves nothing
 * (`github.com-evil.com` is a real domain).
 */
async function sshAliasIsGithub(alias: string): Promise<boolean> {
  if (!/^[\w.-]+$/.test(alias)) return false;
  const r = await runBounded(["ssh", "-G", "--", alias], { stdout: "pipe", stderr: "ignore", timeoutMs: 5_000 });
  if (r.exitCode !== 0) return false;
  const host = r.stdout.match(/^hostname (\S+)$/m)?.[1]?.toLowerCase();
  return !!host && GITHUB_HOSTS.has(host);
}

interface ParsedOrigin { host: string; slug: string; viaSsh: boolean }

function parseOrigin(originUrl: string): ParsedOrigin | null {
  const raw = originUrl.trim();
  let host: string;
  let path: string;
  let viaSsh: boolean;
  const scp = raw.match(/^(?:[\w.-]+@)?([^:/@\s]+):(?!\/\/)(.+)$/);
  if (scp) {
    [host, path, viaSsh] = [scp[1]!, scp[2]!, true];
  } else {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    if (!["https:", "http:", "ssh:", "git+ssh:", "git:"].includes(u.protocol)) return null;
    [host, path, viaSsh] = [u.hostname, u.pathname, u.protocol === "ssh:" || u.protocol === "git+ssh:"];
  }
  const m = path.replace(/^\/+/, "").match(/^([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? { host: host.toLowerCase(), slug: `${m[1]}/${m[2]}`, viaSsh } : null;
}

/** Like `githubSlug`, plus the ssh aliases that `ssh -G` resolves to GitHub. */
export async function resolveGithubSlug(originUrl: string): Promise<string | null> {
  const o = parseOrigin(originUrl);
  if (!o) return null;
  if (GITHUB_HOSTS.has(o.host)) return o.slug;
  return o.viaSsh && (await sshAliasIsGithub(o.host)) ? o.slug : null;
}

export type GitRun = (args: string[], cwd?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

/** An origin that does not answer must not stop the round of all remote cards: 60 s and move on. */
const GIT_TIMEOUT_MS = 60_000;
const realGit: GitRun = async (args, cwd) => {
  return runGit(cwd ?? process.cwd(), args, { timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: "0" } });
};

export interface CloudNodeDeps {
  api: CloudApi;
  /** The card's checkout, to build the bundle of the delivered branch. */
  repoPathOfTask: (taskId: string) => string | null;
  git?: GitRun;
  /** Silence after which an unfinished session is stalled (default 15 min). */
  stallMs?: number;
  now?: () => number;
  /**
   * Where live runs are kept between restarts. The lane remembers the last run only
   * in memory: after a restart it requeues the card and calls `createRun` without cancelling
   * anything. A paired node is idempotent on `originTaskId`; this file is so thanks to this.
   */
  statePath?: string;
  /**
   * One owner-facing notice per cause (an account the cloud refuses, a repository it cannot reach):
   * `key` names the cause, so the same one is never sent twice while it lasts.
   */
  notify?: (n: { key: string; title: string; body: string }) => void;
  /** How long a refusal about one repository holds (default 6 h), after which one launch tries again. */
  repoRefusalMs?: number;
  /** Measure cadence and quota hold of the seats (see `createCloudSlots`). */
  slotsEveryMs?: number;
  slotsHoldMs?: number;
  /** The Mac bridge, absent while it is off (the default). */
  bridge?: CloudBridge;
  /** All the vdm accounts, in priority order: a launch tries them in turn (`accounts.ts`). Absent = the one login. */
  rotation?: CloudAccountRotation;
  /** Of these accounts, the ones this card may launch on now, best first (`usage/cloud-pace.ts`). Unset = as given. */
  chooseAccounts?: (taskId: string, accounts: string[], loadOf: (account: string) => { live: number; young: number }) => string[];
  /** Why no account may take a card of this repository now, as the queue's brake says it. */
  waitReason?: (slug: string | null) => string | null;
}

interface CloudRun extends PushWatch {
  taskId: string;
  account?: string;
  startedAt?: number;
  originUrl: string;
  branch: string;
  cursor?: string;
  /** The lane "lures" the first report and does not write it: the first one stays empty on purpose. */
  reported: boolean;
  done: boolean;
  /** Agents the session started in the background and that are still at work. */
  agentsOpen?: number;
  /** A turn ended well while those agents were at work: an update, not the delivery. */
  heldResult?: boolean;
  failed: boolean;
  resultText: string;
  resultId?: string;
  /** Closed actions the session asked the Mac bridge for, not yet run. */
  bridgeAsks?: BridgeRequest[];
  /** True while a session taken up after a restart is read again from its first event. */
  replaying?: boolean;
  /** Bridge lines for the thread (audit, results), written on the next report. */
  bridgeNotes?: NodeRunComment[];
  /** Branches the session itself says it pushed, in the order it pushed them. */
  pushedBranches: string[];
  asks: Map<string, { tool: string; answered: boolean }>;
  lastEventAt: number;
  /** Consecutive rounds in which origin did not answer the delivered-branch lookup. */
  originFails: number;
  /** A card the cloud cannot take: it closes in review with the reason, without a session. */
  refused?: string;
  /** The session is finished and delivered: a cancel afterwards must not archive it. */
  finished?: boolean;
  /** The ready bundle, computed when the session finishes (base = what the checkout already has). */
  bundle?: { base: string; result: BundleResult };
}

/** `account`: the login folder that created the session; every later call goes through it. */
interface PersistedRun { taskId: string; originUrl: string; branch: string; account?: string; startedAt?: number }

const ORIGIN_RETRIES = 10;
/** How every answer of the bridge to a session begins. */
const BRIDGE_ANSWER = "Mac bridge:";
const EMPTY: Omit<NodeRunReport, "status" | "dispatchState" | "dispatchError" | "comments"> = {
  deliveryBranch: null, deliveryCommit: null, baseSha: null, stat: null,
};

export function createCloudNodeClient(deps: CloudNodeDeps) {
  const git = deps.git ?? realGit;
  const runs = new Map<string, CloudRun>();
  const stallMs = deps.stallMs ?? 15 * 60_000;
  const now = deps.now ?? Date.now;

  function loadPersisted(): Record<string, PersistedRun> {
    if (!deps.statePath || !existsSync(deps.statePath)) return {};
    try { return JSON.parse(readFileSync(deps.statePath, "utf8")) as Record<string, PersistedRun>; }
    catch { return {}; }
  }
  function savePersisted(all: Record<string, PersistedRun>) {
    if (!deps.statePath) return;
    mkdirSync(dirname(deps.statePath), { recursive: true });
    const tmp = `${deps.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2));
    renameSync(tmp, deps.statePath);
  }
  function persist(sid: string, run: PersistedRun) { savePersisted({ ...loadPersisted(), [sid]: run }); }
  function forget(sid: string) {
    const all = loadPersisted();
    if (sid in all) { delete all[sid]; savePersisted(all); }
  }

  const load = createAccountLoad({ now, persisted: loadPersisted, runs });

  function newRun(p: PersistedRun): CloudRun {
    return { ...p, reported: false, done: false, failed: false, resultText: "", pushCalls: new Set(), pushDenied: false, pushedBranches: [], asks: new Map(), lastEventAt: now(), originFails: 0 };
  }

  /**
   * A session of a previous process: after a restart the lane goes back to READING the run its card
   * names, and never asks to create it again. Without this the reader found nothing in memory and
   * answered «working» for ever: 24/12, a restart at 00:46Z left 18 finished sessions uncollected.
   */
  function resume(sid: string): CloudRun | undefined {
    const p = loadPersisted()[sid];
    if (!p) return undefined;
    const run: CloudRun = { ...newRun(p), replaying: true };
    runs.set(sid, run);
    return run;
  }

  /** `undefined` = origin did not answer (retry), `null` = the branch is not there. */
  async function remoteSha(originUrl: string, ref: string): Promise<string | null | undefined> {
    const r = await git(["ls-remote", originUrl, ref]);
    if (r.code !== 0) return undefined;
    return r.stdout.split(/\s+/)[0] || null;
  }

  /**
   * The branches on origin named like the one we asked for plus a suffix (`<branch>-<anything>`).
   * The cloud harness appends its own to the branch of a session, so the bare name never exists.
   * Each comes with its tip, from the SAME answer: asking again for the sha would leave a gap in which a
   * mute origin reads as «branch not pushed». `undefined` = origin did not answer, `[]` = none. Sorted by
   * name, so a card with two suffixed branches always resolves to the same one.
   */
  async function suffixedBranches(originUrl: string, branch: string): Promise<Array<{ name: string; sha: string }> | undefined> {
    const r = await git(["ls-remote", originUrl, `refs/heads/${branch}-*`]);
    if (r.code !== 0) return undefined;
    const prefix = "refs/heads/";
    return r.stdout.split("\n")
      .map((l) => l.split(/\s+/))
      .filter(([sha, ref]) => !!sha && !!ref && ref.startsWith(prefix))
      .map(([sha, ref]) => ({ name: ref!.slice(prefix.length), sha: sha! }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async function defaultBranch(originUrl: string): Promise<string> {
    const r = await git(["ls-remote", "--symref", originUrl, "HEAD"]);
    return r.stdout.match(/ref: refs\/heads\/(\S+)\s+HEAD/)?.[1] ?? "main";
  }

  /** Stops the session and stops following it. Best effort: the API does not say whether it stopped. */
  async function stop(sid: string) {
    const pin = runs.get(sid)?.account ?? loadPersisted()[sid]?.account;
    const taskId = runs.get(sid)?.taskId ?? loadPersisted()[sid]?.taskId;
    if (taskId) deps.bridge?.end?.(taskId);
    runs.delete(sid);
    forget(sid);
    try { await deps.api.stopSession(sid, pin); } catch { /* already closed */ }
  }

  /**
   * The bundle of the delivered branch, against a commit the checkout ALREADY has: the base is the
   * merge-base between the branch tip and the checkout's HEAD, not origin's HEAD at launch
   * (a checkout behind origin would not have it, and the plumbing would refuse).
   * Temporary bare repo with the checkout's objects borrowed: the checkout is left untouched.
   */
  async function prepareBundle(run: CloudRun, branch: string): Promise<{ base: string; result: BundleResult }> {
    const repo = deps.repoPathOfTask(run.taskId);
    if (!repo) throw new Error("questo progetto non ha un checkout su questa macchina");
    const dir = await mkdtemp(join(tmpdir(), "topics-cloud-bundle-"));
    try {
      const must = async (args: string[], cwd: string, what: string) => {
        const r = await git(args, cwd);
        if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim() || `exit ${r.code}`}`);
        return r.stdout.trim();
      };
      const objects = await must(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo, "checkout illeggibile");
      const localHead = await must(["rev-parse", "HEAD"], repo, "HEAD del checkout");
      await must(["init", "--bare", "-q", dir], tmpdir(), "repo temporaneo");
      await writeFile(join(dir, "objects/info/alternates"), join(objects, "objects") + "\n");
      await must(["fetch", "-q", run.originUrl, `+refs/heads/${branch}:refs/heads/${branch}`], dir, `fetch del ramo ${branch}`);
      const base = await must(["merge-base", `refs/heads/${branch}`, localHead], dir, "il ramo non ha storia in comune col checkout");
      const tip = await must(["rev-parse", `refs/heads/${branch}`], dir, "punta del ramo");
      if (tip === base) return { base, result: { empty: true } };
      const file = join(dir, "out.bundle");
      await must(["bundle", "create", file, `refs/heads/${branch}`, `^${base}`], dir, "bundle");
      return { base, result: { empty: false, bytes: new Uint8Array(await readFile(file)) } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  function apply(run: CloudRun, ev: CloudEvent) {
    watchPush(run, ev);
    if (deps.bridge && ev.type === "assistant" && !ev.parent_tool_use_id) {
      const blocks = ((ev.message as { content?: unknown } | undefined)?.content ?? []) as Array<{ type?: string; text?: string }>;
      for (const b of Array.isArray(blocks) ? blocks : []) {
        if (b.type === "text" && typeof b.text === "string") (run.bridgeAsks ??= []).push(...parseBridgeRequests(b.text));
      }
    }
    // Read again from the start: a request the previous process already answered is not run twice.
    if (run.replaying && ev.type === "user" && JSON.stringify(ev.message ?? "").includes(BRIDGE_ANSWER)) run.bridgeAsks?.shift();
    if (ev.type === "system" && ev.subtype === "background_tasks_changed" && Array.isArray(ev.tasks)) {
      // Agents only: a dev server left in the background never ends.
      run.agentsOpen = (ev.tasks as Array<{ task_type?: string }>).filter((t) => t?.task_type === "local_agent").length;
    } else if (ev.type === "result") {
      // The turn ends each time the session waits for its agents, and the end of an agent wakes it
      // again. Taking the first end as the delivery collected half a job (24/12/2026, four cards).
      run.heldResult = ev.subtype === "success" && !!run.agentsOpen;
      run.done = !run.heldResult;
      run.failed = ev.subtype !== "success";
      run.resultText = typeof ev.result === "string" ? ev.result : run.resultText;
      run.resultId = typeof ev.uuid === "string" ? ev.uuid : run.resultId;
    } else if (
      ev.type === "system" && typeof ev.branch === "string" &&
      (ev.subtype === "code_change_published" || (ev.subtype === "vcs_state_changed" && ev.kind === "push"))
    ) {
      // `vcs_state_changed` with kind «push» is what a real session emits (measured on ff0bb951);
      // `code_change_published` is the older name this file already knew.
      if (!run.pushedBranches.includes(ev.branch)) run.pushedBranches.push(ev.branch);
    } else if (isPermissionAsk(ev) && typeof ev.request_id === "string") {
      const req = (ev.request ?? {}) as { tool_name?: string };
      run.asks.set(ev.request_id, { tool: req.tool_name ?? "tool", answered: false });
    } else if (ev.type === "control_cancel_request" && typeof ev.request_id === "string") {
      // The session withdrew the question: it is no longer waiting for anyone.
      const a = run.asks.get(ev.request_id);
      if (a) a.answered = true;
    } else if (ev.type === "control_response") {
      const id = (ev.response as { request_id?: string } | undefined)?.request_id;
      const a = id ? run.asks.get(id) : undefined;
      if (a) a.answered = true;
    }
  }

  // DOES THIS ACCOUNT HAVE AN ACTIVE CLOUD ENVIRONMENT? `null` = not asked yet,
  // or the last question got no answer (network): only a definite answer moves it.
  // The heartbeat reads it (`environmentReady`): without one the cloud row is not
  // online, and the overflow does not send cards there.
  let envReady: { ok: boolean; reason: string; account: string | null } | null = null;
  let envAskedAt = -Infinity;
  let envAsking: Promise<void> | null = null;
  // The account that would launch right now. Every answer below is about THIS one: when it
  // changes, the old answers are dropped (`syncAccount`) and the next probe asks again.
  let currentAccount: string | null = null;
  let accountAskedAt = -Infinity;
  /** Refusals about one repository, per «account + repository», each with its expiry. */
  const repoRefusals = createRepoRefusals({ now, holdMs: deps.repoRefusalMs });
  /** Causes already announced to the owner and still true. */
  const announced = new Set<string>();
  // The seats: measured against the account, lowered by a quota refusal, raised again after the window.
  let probeRepo: string | null = null;
  const cloudSlots = createCloudSlots({
    now,
    everyMs: deps.slotsEveryMs,
    holdMs: deps.slotsHoldMs,
    measure: async () => {
      if (!probeRepo || !cloudApiIsReal()) return null;
      const repo = probeRepo;
      const r = await measureCloudSlots(deps.api, repo);
      // A probe repository the GitHub app cannot reach says nothing about the seats: it is that
      // repository's answer, not the account's. Remember it, forget it as the probe, measure later.
      if (r.accepted === 0 && r.refusalError instanceof CloudRepoAccessError) {
        repoRefusals.refuse(r.refusalError.account ?? currentAccount, repo);
        if (probeRepo === repo) probeRepo = null;
        return null;
      }
      return r;
    },
  });

  function announce(key: string, title: string, body: string) {
    if (announced.has(key)) return;
    announced.add(key);
    try { deps.notify?.({ key, title, body }); } catch { /* a notice that fails never blocks the lane */ }
  }

  /** A different account than the one the answers were given for: they no longer hold. */
  function syncAccount(account: string | null) {
    if (account == null || account === currentAccount) return;
    const switched = currentAccount !== null;
    currentAccount = account;
    if (envReady && envReady.account !== account) { envReady = null; envAskedAt = -Infinity; }
    // Learning the account for the first time is not a change: what was announced stays announced.
    if (switched) announced.clear();
  }
  async function refreshAccount(everyMs = 60_000) {
    if (now() - accountAskedAt < everyMs || !deps.api.accountKey) return;
    accountAskedAt = now();
    syncAccount(await deps.api.accountKey());
  }

  /** The cloud refuses the whole account: the answer is kept for it, and the owner hears once. */
  function accountRefused(err: CloudSetupError) {
    const account = err.account ?? currentAccount;
    if (err.reason === "cloud_account") {
      syncAccount(account);
      envReady = { ok: false, reason: err.message, account };
      announce(`account:${err.message}`, "Il cloud di Claude non può lavorare le card",
        `${err.message}. Controlla il login di Claude Code su questa macchina${account ? ` (account ${account})` : ""} e che abbia un ambiente cloud attivo: finché non cambia, le card vanno su un'altra macchina.`);
    }
  }

  /** The environment id, or a `CloudSetupError` (the lane parks the card with its words). */
  async function environmentId(): Promise<{ id: string; account: string | null }> {
    try {
      const { id, account } = await deps.api.defaultEnvironmentId();
      syncAccount(account);
      envReady = { ok: true, reason: "", account: currentAccount };
      return { id, account };
    } catch (err) {
      if (err instanceof CloudSetupError) {
        if (err.reason === "cloud_account") accountRefused(err);
        else envReady = { ok: false, reason: err.message, account: err.account ?? currentAccount };
      }
      throw err;
    } finally { envAskedAt = now(); }
  }

  /**
   * With several accounts the node is ready when ANY of them has an active environment: the
   * Keychain login alone answering 401/403 took the whole node offline (07/12/2026). Returns
   * false when there is no rotation, so the single-login path asks instead.
   */
  async function rotationEnvironment(): Promise<boolean> {
    const candidates = deps.rotation?.order() ?? [];
    if (candidates.length === 0) return false;
    let reason = "nessun account cloud ha un ambiente attivo";
    try {
      for (const account of candidates) {
        try {
          await deps.api.defaultEnvironmentId(account);
          envReady = { ok: true, reason: "", account };
          return true;
        } catch (err) {
          if (!(err instanceof CloudSetupError)) return true; // the network, not an answer: keep the last one
          reason = err.message;
          deps.rotation!.block(account, "refused", err.message);
        }
      }
      envReady = { ok: false, reason, account: null };
      return true;
    } finally { envAskedAt = now(); }
  }

  /** Words for a person: the repository the account cannot reach, and what to do. */
  function repoRefusedMessage(slug: string, account: string | null): string {
    return `L'app GitHub di Claude non ha accesso al repository ${slug}${account ? ` per l'account ${account}` : ""}: ` +
      "il cloud non può clonarlo. Dai all'app l'accesso al repository (impostazioni GitHub) o cambia account.";
  }

  /**
   * The closed actions the session asked for since the last round: each runs here, its
   * file joins the thread as an attachment, and the session hears the outcome in a message.
   */
  async function runBridgeAsks(sid: string, run: CloudRun): Promise<void> {
    if (!deps.bridge || !run.bridgeAsks?.length) return;
    for (const req of run.bridgeAsks.splice(0)) {
      const res = await deps.bridge.act(run.taskId, req);
      const id = `bridge-${req.action}-${sid}-${crypto.randomUUID().slice(0, 8)}`;
      const c = note(id, res.status === 200 ? res.note : `Ponte Mac: richiesta rifiutata (${res.status}, ${res.note}).`); // allow-italian: text a person reads
      if (res.status === 200) c.media = [res.media];
      (run.bridgeNotes ??= []).push(c);
      const answer = res.status === 200
        ? `${BRIDGE_ANSWER} the screenshot of ${req.url} is attached to the card's thread.`
        : `${BRIDGE_ANSWER} refused (${res.status}: ${res.note}).`;
      try { await deps.api.sendMessage(sid, answer, run.account); } catch { /* the thread already has the outcome */ }
    }
  }

  const note = (id: string, content: string): NodeRunComment =>
    ({ id, author: "system", kind: "service", createdAt: new Date().toISOString(), content });

  const client = {
    loadOf: load.of,
    /** Until when this account does not reach the repository, or null: the brake counts it out, as the launch does. */
    repoRefusedUntil: (account: string, slug: string): number | null => repoRefusals.live(account, slug),
    /** Sessions this server started that are not finished: what the tray counts as live. */
    liveCount(): number { return [...runs.values()].filter((r) => !r.done && !r.finished && !r.refused).length; },
    /** Live sessions per launching account (the cloud row's per-account line). */
    liveCountOf(account: string): number { return [...runs.values()].filter((r) => !r.done && !r.finished && !r.refused && r.account === account).length; },
    /** The last definite answer on the account's cloud environment: `null` = none yet. */
    environmentReady(): { ok: boolean; reason: string } | null {
      return envReady ? { ok: envReady.ok, reason: envReady.reason } : null;
    },
    /** The seats the account takes at once: measured, lowered by a quota refusal. */
    slots: cloudSlots,
    /** A repository the account reaches, learned from the cards: the measurement opens its probe sessions on it. */
    noteRepo(slug: string): void {
      if (repoRefusals.live(currentAccount, slug) === null) probeRepo = slug;
    },
    /** Refused by EVERY account that may launch (the rotation's, else the one login), or null (`repo-refusals.ts`). */
    repoRefusal(slug: string): RepoRefusal | null {
      const candidates = deps.rotation?.order() ?? [];
      return repoRefusals.ofAll(candidates.length > 0 ? candidates : [currentAccount], slug);
    },
    /** Is this repository refused by every account that may launch? (memory with expiry) */
    repoRefused(slug: string): boolean {
      return client.repoRefusal(slug) !== null;
    },
    /** Ask again, at most every `everyMs`: the heartbeat calls it on every beat. */
    probeEnvironment(everyMs = 5 * 60_000): Promise<void> {
      if (envAsking) return envAsking;
      envAsking = (async () => {
        // With a rotation the answer belongs to the account that gave it, not to the Keychain login.
        if (!deps.rotation?.order().length) await refreshAccount().catch(() => {});
        if (now() - envAskedAt < everyMs) return;
        if (await rotationEnvironment()) return;
        await environmentId().catch(() => {});
      })().finally(() => { envAsking = null; });
      return envAsking;
    },

    async createRun(input: { body: CreateRunBody }): Promise<{ runId: string }> {
      const { body } = input;
      // After a restart the lane relaunches the same card: the live session is resumed.
      for (const [sid, p] of Object.entries(loadPersisted())) {
        if (p.taskId !== body.originTaskId) continue;
        if (!runs.has(sid)) runs.set(sid, newRun(p));
        return { runId: sid };
      }
      const slug = await resolveGithubSlug(body.originUrl);
      // Outside GitHub the cloud session cannot clone (the e2e suite's fake can). This is not
      // a mute node to retry: the card goes to review with the reason.
      if (!slug && cloudApiIsReal()) {
        const sid = `refused-${crypto.randomUUID()}`;
        runs.set(sid, { ...newRun({ taskId: body.originTaskId, originUrl: body.originUrl, branch: "" }), refused: `il cloud di Claude clona solo da GitHub, e l'origin di questo progetto è ${body.originUrl}` });
        return { runId: sid };
      }
      // A card that already has a branch starts from it, not from main: started from main, the
      // delivery lacked that branch's commits and conflicted with them at the land (df5fd8c5).
      const revision = body.baseBranch?.trim() || await defaultBranch(body.originUrl);
      const branch = `claude/card-${body.originTaskId.slice(0, 8)}-${crypto.randomUUID().slice(0, 4)}`;
      const bridged = deps.bridge?.launch(body) ?? { section: "", notes: [] };
      const session = (environment: string) => ({
        title: body.text.slice(0, 60),
        prompt: sessionPrompt(body, branch, revision, bridged.section),
        source: { repo: slug ?? body.originUrl, revision },
        extraSources: companionSources(`${body.text}\n${body.description ?? ""}`, slug),
        deliveryBranch: branch,
        model: cloudModelFor(body.model),
        effort: body.effort ?? undefined,
        environmentId: environment,
      });
      // Several accounts: chosen at every launch among those with quota, linked to GitHub and not just refused;
      // each refusal moves to the next. Only when every account refused does the card see an error.
      const candidates = deps.rotation?.order() ?? [];
      if (candidates.length > 0) {
        await deps.rotation!.refresh?.();
        const open = deps.rotation!.order(); // after the fresh readings: a spent account is out
        let last: unknown = null;
        // An account that already refused this repository is not asked again until its refusal expires.
        const skipped = slug ? open.filter((a) => repoRefusals.live(a, slug) !== null) : [];
        const tried = new Set<string>();
        // Chosen over ALL the accounts, as the brake does (the spent ones price a session too), then narrowed.
        const ranked = () => deps.chooseAccounts?.(body.originTaskId, deps.rotation!.rows(() => 0).map((r) => r.account), load.of) ?? open;
        for (;;) {
          // Chosen and reserved with no await in between: two launches never both take an account's last room.
          const account = ranked().find((a) => open.includes(a) && !skipped.includes(a) && !tried.has(a));
          if (!account) break;
          tried.add(account);
          const release = load.reserve(account);
          try {
            const env = await deps.api.defaultEnvironmentId(account);
            const id = await deps.api.createSession(session(env.id), account);
            const p: PersistedRun = { taskId: body.originTaskId, originUrl: body.originUrl, branch, account, startedAt: now() };
            const fresh = newRun(p);
            fresh.bridgeNotes = bridged.notes.map((content, i) => note(`bridge-pack-${id}-${i}`, content));
            runs.set(id, fresh);
            persist(id, p);
            return { runId: id };
          } catch (err) {
            last = err;
            const why = err instanceof Error ? err.message : String(err);
            // A repository the GitHub app cannot reach is about THIS card, not the account:
            // blocking the account would take its seats away from every other repository.
            if (err instanceof CloudRepoAccessError) {
              if (slug) repoRefusals.refuse(account, slug);
            } else if (isQuotaRefusal(err)) deps.rotation!.block(account, "quota", why);
            else if (err instanceof CloudSetupError) deps.rotation!.block(account, "refused", why);
            else throw err; // a network error is not the account's answer
          } finally {
            release();
          }
        }
        // Accounts nobody asked are held, not refused: the card waits for them instead of leaving the cloud.
        const waits = open.length === 0 || open.some((a) => !skipped.includes(a) && !tried.has(a));
        if (!waits && last === null && slug && skipped.length > 0) {
          // Every account is known to refuse this repository: the same answer as a fresh refusal, without asking.
          throw Object.assign(new Error(repoRefusedMessage(slug, skipped.join(", "))), { reason: "cloud_repo" });
        }
        if (last instanceof CloudRepoAccessError && slug) {
          const words = repoRefusedMessage(slug, last.account);
          announce(`repo:${last.account ?? "?"}:${slug}`, "Il cloud di Claude non raggiunge un repository", words);
          if (!waits) throw Object.assign(new Error(words), { reason: last.reason });
        }
        if (waits) throw new CloudWaitError(deps.waitReason?.(slug) ?? "nessun account cloud può prendere questa card adesso"); // allow-italian: the text a person reads
        if (isQuotaRefusal(last) || last instanceof CloudRepoAccessError || last instanceof CloudSetupError) {
          const why = last instanceof Error ? last.message : String(last);
          if (isQuotaRefusal(last)) cloudSlots.quotaRefused(why);
          throw new CloudQuotaError(`nessun account cloud accetta l'avvio adesso (${why.slice(0, 120)})`); // allow-italian: the text a person reads
        }
        throw last;
      }
      // The account first: without an active environment nothing can start, and the error is a
      // `CloudSetupError` the lane parks the card with, not a silent node it retries for half an hour.
      const { id: environment, account: launchAccount } = await environmentId();
      let sid: string;
      try { sid = await deps.api.createSession(session(environment), launchAccount ?? undefined); } catch (err) {
        if (err instanceof CloudRepoAccessError && slug) {
          const account = err.account ?? currentAccount;
          syncAccount(account);
          repoRefusals.refuse(account, slug);
          const words = repoRefusedMessage(slug, account);
          announce(`repo:${account ?? "?"}:${slug}`, "Il cloud di Claude non raggiunge un repository", words);
          throw Object.assign(new Error(words), { reason: err.reason });
        }
        if (err instanceof CloudSetupError) accountRefused(err);
        if (isQuotaRefusal(err)) {
          const why = err instanceof Error ? err.message : String(err);
          cloudSlots.quotaRefused(why);
          throw new CloudQuotaError(`il cloud ha raggiunto il limite di uso (${why.slice(0, 120)})`); // allow-italian: the text a person reads
        }
        throw err;
      }
      const p: PersistedRun = { taskId: body.originTaskId, originUrl: body.originUrl, branch, ...(launchAccount ? { account: launchAccount } : {}) };
      const fresh = newRun(p);
      fresh.bridgeNotes = bridged.notes.map((content, i) => note(`bridge-pack-${sid}-${i}`, content));
      runs.set(sid, fresh);
      persist(sid, p);
      return { runId: sid };
    },

    async readRun(input: { runId: string }): Promise<NodeRunReport> {
      const account = runs.get(input.runId)?.account ?? loadPersisted()[input.runId]?.account;
      const report = await client.readRunInner(input);
      return account ? { ...report, account } : report;
    },

    /** The weekly limit of ONE account: skip it in the rotation; true while another account can still launch. */
    blockAccountForWeek(account: string, why: string, untilMs: number): boolean {
      if (!deps.rotation) return false;
      deps.rotation.block(account, "quota", why, untilMs);
      return deps.rotation.order().length > 0;
    },

    async readRunInner(input: { runId: string }): Promise<NodeRunReport> {
      const run = runs.get(input.runId) ?? resume(input.runId);
      if (!run) return { status: "in_progress", dispatchState: "working", dispatchError: null, comments: [], ...EMPTY };
      const first = !run.reported;
      run.reported = true;
      if (run.refused) {
        if (first) return { status: "in_progress", dispatchState: "working", dispatchError: null, comments: [], ...EMPTY };
        runs.delete(input.runId);
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_refused", comments: [note(`refused-${input.runId}`, `Non parte nel cloud: ${run.refused}.`)], reason: run.refused, ...EMPTY };
      }
      for (;;) {
        const page = await deps.api.events(input.runId, run.cursor, run.account);
        if (page.last_id) run.cursor = page.last_id;
        for (const ev of page.data) apply(run, ev);
        if (page.data.length) run.lastEventAt = now();
        if (!page.has_more) break;
      }
      run.replaying = false;
      // A finished session needs no answer, and a message would start it again.
      if (run.done) run.bridgeAsks = [];
      const link = `https://claude.ai/code/${input.runId}`;
      const comments: NodeRunComment[] = [];
      await runBridgeAsks(input.runId, run);
      if (!first && run.bridgeNotes?.length) comments.push(...run.bridgeNotes.splice(0));
      // Same policy as the local cards: ordinary tools are allowed at once; only what needs a
      // person's words becomes a question in the thread (never a push on the Claude app).
      for (const [id, a] of run.asks) {
        if (a.answered) continue;
        const verdict = decideCloudPermission(a.tool);
        try { await deps.api.respondPermission(input.runId, id, verdict.allow, verdict.message, run.account); } catch { continue; }
        a.answered = true;
        if (verdict.needsPerson && !first) comments.push(note(`ask-${id}`, `La sessione cloud voleva chiederti qualcosa (${a.tool}): ho risposto di scegliere da sola. Guardala su ${link}`)); // allow-italian: text a person reads
      }
      if (first) return { status: "in_progress", dispatchState: "working", dispatchError: null, comments, ...EMPTY };

      // A paused VM or a polling that no longer sees anything: the card is stalled, never delivered.
      // An open question is not silence: the session is waiting for a person, it is not stalled.
      const waitingOnPerson = [...run.asks.values()].some((a) => !a.answered);
      // Agents that never report back: what the session said last is its delivery, not a stall.
      if (run.heldResult && !waitingOnPerson && now() - run.lastEventAt > stallMs) run.done = true;
      if (!run.done && !waitingOnPerson && now() - run.lastEventAt > stallMs) {
        const minutes = Math.round(stallMs / 60_000);
        await stop(input.runId);
        comments.push(note(`stall-${input.runId}`, `La sessione cloud non manda eventi da ${minutes} minuti: l'ho fermata. Guardala su ${link}`));
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_session_stalled", comments, reason: `la sessione cloud è rimasta muta per ${minutes} minuti`, ...EMPTY };
      }
      if (!run.done) return { status: "in_progress", dispatchState: "working", dispatchError: null, comments, aliveAt: run.lastEventAt, ...EMPTY };
      deps.bridge?.end?.(run.taskId);

      if (run.failed) {
        runs.delete(input.runId);
        forget(input.runId);
        comments.push({
          id: run.resultId ?? `result-${input.runId}`, author: "agent", kind: "delivery", createdAt: new Date().toISOString(),
          content: `La sessione cloud è finita con un errore${run.resultText ? `: ${run.resultText}` : "."}\n\nSessione: ${link}`,
        });
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_session_failed", comments, reason: "la sessione cloud è finita con un errore", ...EMPTY };
      }
      // The delivered branch is looked up on origin: that is where the session pushed it.
      let branch: string | null = null;
      let commit: string | null = null;
      let unreachable = false;
      let ambiguous: string[] = [];
      // What the session itself says it pushed (the latest first) outranks the name we asked for.
      for (const b of [...new Set([...run.pushedBranches].reverse().concat(run.branch))].filter(Boolean)) {
        const sha = await remoteSha(run.originUrl, `refs/heads/${b}`);
        if (sha === undefined) { unreachable = true; continue; }
        if (sha) { branch = b; commit = sha; break; }
      }
      // Neither a declared push nor the asked-for name exists: the harness may have suffixed it.
      if (!branch && !unreachable && run.branch) {
        const found = await suffixedBranches(run.originUrl, run.branch);
        if (found === undefined) unreachable = true;
        // Several branches under one prefix: picking one would deliver somebody else's work, a person decides.
        else if (found.length === 1) { branch = found[0]!.name; commit = found[0]!.sha; }
        else ambiguous = found.map((f) => f.name);
      }
      // A mute origin does not mean «branch not pushed»: retry on the next round, up to 10.
      if (!branch && unreachable && ++run.originFails < ORIGIN_RETRIES) {
        return { status: "in_progress", dispatchState: "working", dispatchError: null, comments, ...EMPTY };
      }
      runs.delete(input.runId);
      forget(input.runId);
      comments.push({
        id: run.resultId ?? `result-${input.runId}`, author: "agent", kind: "delivery", createdAt: new Date().toISOString(),
        content: `${run.resultText || "Sessione cloud finita."}\n\nSessione: ${link}`,
      });
      if (!branch && unreachable) {
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_origin_unreachable", comments, reason: `origin non risponde, e il ramo \`${run.branch}\` non si è potuto cercare`, ...EMPTY };
      }
      // GitHub refused the session's push (403): the work stays in the VM and no branch name
      // can fix it. The account cannot write to this repository, so remember it: the next launch
      // rotates to another account, or leaves the cloud when none can push (21/12/2026, ~10 cards a day).
      if (!branch && ambiguous.length === 0 && run.pushDenied) {
        const slug = await resolveGithubSlug(run.originUrl);
        const account = run.account ?? currentAccount;
        if (slug) repoRefusals.refuse(account, slug);
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_push_denied", comments, reason: `GitHub ha rifiutato il push della sessione (403) e il lavoro è rimasto solo nella sessione: l'account${account ? ` ${account}` : ""} non può scrivere su questo repository`, ...EMPTY };
      }
      if (!branch) {
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_no_branch", comments, reason: ambiguous.length
          ? `la sessione ha spinto più rami che iniziano per \`${run.branch}-\` (${ambiguous.map((b) => `\`${b}\``).join(", ")}): non ne scelgo uno io`
          : `la sessione non ha spinto il ramo \`${run.branch}\` su origin`, ...EMPTY };
      }
      try {
        run.bundle = await prepareBundle(run, branch);
        run.finished = true;
        runs.set(input.runId, run); // only for fetchBundle, which comes right after
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        return { status: "review", dispatchState: "needs_input", dispatchError: "cloud_bundle_failed", comments, reason: `il ramo \`${branch}\` è su origin ma non si è potuto preparare qui (${why})`, ...EMPTY };
      }
      return { status: "review", dispatchState: "delivered", dispatchError: null, comments, deliveryBranch: branch, deliveryCommit: commit, baseSha: run.bundle.base, stat: null };
    },

    /** A bridge attachment's bytes: only files the bridge itself wrote, never another path. */
    async fetchMedia(input: { path: string }): Promise<Uint8Array | null> {
      if (!deps.bridge?.ownsMedia(input.path)) return null;
      try { return new Uint8Array(await readFile(input.path)); } catch { return null; }
    },

    async fetchBundle(input: { runId: string }): Promise<BundleResult> {
      const run = runs.get(input.runId);
      runs.delete(input.runId);
      if (!run?.bundle) throw new Error("nessun bundle pronto per questa corsa");
      return run.bundle.result;
    },

    async cancelRun(input: { runId: string }): Promise<void> {
      if (input.runId.startsWith("refused-")) { runs.delete(input.runId); return; }
      // A session already finished and delivered is not touched: the delivery note links it, and
      // archiving it because the card goes back would take its history away from whoever reviews.
      const live = runs.get(input.runId);
      if (live?.finished) { runs.delete(input.runId); return; }
      if (!live && !(input.runId in loadPersisted())) return;
      await stop(input.runId);
    },
  };
  return client;
}

