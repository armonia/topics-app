import { openSync, closeSync, writeFileSync } from "fs";
import type { AppContext } from "../types";
import { augmentEnv } from "../utils/path-env";
import { killProcessTree } from "../lib/process-tree";
import { getDescendantPids } from "../lib/process-tree";
import { commandArgv, endedWhileAway, jobArgv, readExitCode } from "../lib/command-process";
import { captureProcessGroup, closeCommandProcessGroup, commandProcessGroupStopPath, commandProcessGroup, forgetCommandProcessGroupIfGone, processGroupAlive, processGroupIdentityMatches, registerCommandProcessGroup, type ProcessGroupIdentity } from "../lib/command-process-groups";
import { cardIdForTopic, configureCommandGroupLifecycle, createCommandGroupHooks } from "./command-process-lifecycle";
import { closeRegistryRun } from "../lib/command-runs";
import { requestProcessExitWake, wakeDelivered, wakeOwedAtExit, WAKE_TAIL_LINES } from "../lib/process-exit-wake";
import { isWatchedBySession } from "../lib/process-wait";
import { agentBaseEnv } from "../lib/agent-env";
import { getSubagentBySessionKey, isAdoptedSubagent } from "../lib/subagent-store";
import { applyJobQuota } from "../services/agent-job-quota";
import { commandLabel, commandWorkOver, pushBackgroundChanged } from "../lib/command-background";
import { commandProcessesOf, serviceWatch, servicesOver, SERVICE_END_SHOWN_MS, SERVICE_WATCH_MIN_MS, type ServiceRowLike } from "../lib/command-services";
import { getListeningPorts, listenersOf, servesHtml } from "../lib/listening-ports";
import { isPidAlive } from "../lib/pid-liveness";
import { topicIdOfSubject } from "../../shared/attention";
import { addToRecent, endFollow, followLog, followOf, pumpTail, startFollow } from "./processes-output";
import { existsSync } from "fs";
import { resolveCommandMaxMinutes } from "../services/app-settings";
import { closeRunAskpass, openRunAskpass } from "./processes-askpass";
import type { PasswordPrompt } from "../../shared/command-runs";
import { exitPathOf, loadProcessRegistry, logPathOf, pidStartTime, saveState, stderrPathOf, stdinPathOf, timeoutMarkPathOf } from "./processes-persist";
import { broadcastScriptsUpdate, lastLineOf } from "./processes-snapshot";
import { type ScriptProcess, isJobRun, isPersonRun, recentScripts, runningScripts, _broadcastCtx } from "./processes-state";

/**
 * THE ONE WAY A COMMAND'S ROW CLOSES: its exit (`proc.exited`), the pid gone
 * after a re-adoption (`pollPidExit`), found dead at boot, or a Stop on a
 * process that was already gone. The outcome is read, never assumed: the exit
 * file the wrapper wrote, «stopped» after a Stop, and neither means unknown,
 * never «done».
 */
export function finishCommand(sp: ScriptProcess, how: { foundDead?: boolean } = {}): void {
  const cmd = sp.cmd;
  if (!cmd || sp.status !== "running") return;
  // A failed stop only holds the row while the process is still there: once the pid is
  // gone nothing can be retried, and a row left «running» forever is re-sent to every
  // window in each `scripts:updated` snapshot (card feebaa55: 1303 dead rows, 500 KB a frame).
  if ((cmd.closing && !cmd.stopped) || (cmd.stopFailed && sp.pid && isPidAlive(sp.pid))) return;
  pumpTail(sp); // the last lines it wrote before exiting
  sp.tail = undefined;
  endFollow(sp);
  const code = readExitCode(exitPathOf(sp.processId));
  if (cmd.capMinutes && !cmd.stopped && existsSync(timeoutMarkPathOf(sp.processId))) cmd.timedOut = true;
  if (cmd.stopped) { sp.status = "error"; sp.exitCode = -1; }
  else if (code === null) { sp.status = "error"; sp.exitCode = undefined; }
  else { sp.status = code === 0 ? "done" : "error"; sp.exitCode = code; }
  // Found dead at boot it ended while the server was down: the boot is not when.
  sp.completedAt = how.foundDead ? endedWhileAway(exitPathOf(sp.processId), logPathOf(sp.processId), sp.startedAt) : new Date().toISOString();
  closeRunAskpass(sp.processId);
  sp.proc = null;
  runningScripts.delete(sp.processId);
  addToRecent(sp);
  cmd.wake = wakeOwedAtExit({
    wake: cmd.wake, topicId: cmd.topicId, stopped: !!cmd.stopped,
    watchedBySession: isWatchedBySession(sp.processId, cmd.sessionKey),
  });
  saveState();
  if (_broadcastCtx) { broadcastScriptsUpdate(_broadcastCtx); pushBackgroundChanged(_broadcastCtx, cmd); }
  // An ended server keeps its addresses while the chat says how it ended, then they go.
  if (commandServiceWatch.listenOf(sp.processId)) setTimeout(() => commandServiceWatch.forget(sp.processId), SERVICE_END_SHOWN_MS * 2).unref?.();
  if (cmd.wake) requestWakeFor(sp);
  if (cmd.origin === "person") settlePersonRun(sp);
  if (cmd.origin === "job") { signalGroupHup(sp.processId); settleJobRun(sp); }
  forgetCommandProcessGroupIfGone(sp.processId);
}

/** How a scheduled command ended, as the engine reads it (R11, R13). */
export interface JobCommandEnd {
  processId: string; jobId: string; runId: string;
  /** Null: no code was written (killed before it could). */
  exitCode: number | null;
  /** Ended by a Stop of Topics, not on its own. */
  stopped: boolean;
  /** The wrapper's own time limit fired. */
  timedOut: boolean;
}
let jobEndListener: ((end: JobCommandEnd) => void) | null = null;

function jobEndOf(sp: ScriptProcess): JobCommandEnd | null {
  const job = sp.cmd?.job;
  if (!job) return null;
  return {
    processId: sp.processId, jobId: job.jobId, runId: job.runId,
    exitCode: sp.cmd?.stopped ? null : sp.exitCode ?? null, stopped: !!sp.cmd?.stopped,
    timedOut: existsSync(timeoutMarkPathOf(sp.processId)),
  };
}

/** A scheduled command ended: its run closes in the engine, once. Without a listener the row waits (it is not pruned) for the one that comes at boot. */
export function settleJobRun(sp: ScriptProcess): void {
  const end = jobEndOf(sp);
  if (!end || !jobEndListener || sp.status === "running" || sp.jobSettled) return;
  sp.jobSettled = true;
  try { jobEndListener(end); } catch (error) { console.warn("[processes] closing the run of a scheduled command failed:", error); }
}

/** The engine's door: from now on every ended job row closes its run, and those that ended before it existed close now. */
export function setJobCommandEndListener(listener: ((end: JobCommandEnd) => void) | null): void {
  jobEndListener = listener;
  if (!listener) return;
  loadProcessRegistry();
  for (const sp of [...recentScripts]) if (isJobRun(sp) && !sp.jobSettled) settleJobRun(sp);
}

/** SIGHUP to what is left of the group once the command is over (R11). */
function signalGroupHup(processId: string): void {
  const group = commandProcessGroup(processId);
  if (!group || !processGroupAlive(group.pgid)) return;
  try { process.kill(-group.pgid, "SIGHUP"); } catch { /* the group may have gone since the check */ }
}

/** A person's run ended: its row in `command_runs` closes (`closeRegistryRun`), once the router has a database. */
export function settlePersonRun(sp: ScriptProcess): void {
  if (_broadcastCtx && sp.status !== "running" && sp.cmd) closeRegistryRun(_broadcastCtx, { ...sp, stopped: !!sp.cmd.stopped, passwordCancelled: !!sp.cmd.passwordCancelled });
}
/**
 * The rows that can be a chat's server, watched for their ports: every
 * `run_command` and an agent's `run_script` (BGVIS-08), and a chat's background
 * Bash (BGVIS-09). The last two read as a command that wakes nobody.
 */
function* serviceRows(rows: Iterable<ScriptProcess>): Generator<ServiceRowLike> {
  for (const sp of rows) {
    if (sp.cmd) yield sp;
    else if (sp.agentRun) yield { ...sp, cmd: { ...sp.agentRun, wake: false } };
    else if (sp.shell?.topicId) {
      const { sessionKey, topicId, stopped } = sp.shell;
      yield { ...sp, cmd: { sessionKey, topicId, wake: false, ...(stopped ? { stopped } : {}) } };
    }
  }
}
export const commandServiceWatch = serviceWatch({
  rows: () => serviceRows(runningScripts.values()),
  listenersOf: async (pids) => listenersOf(pids, await getListeningPorts(SERVICE_WATCH_MIN_MS / 2), getDescendantPids),
  alive: isPidAlive,
  onChange: (row) => { if (_broadcastCtx && row.cmd) { broadcastScriptsUpdate(_broadcastCtx); pushBackgroundChanged(_broadcastCtx, row.cmd); } },
  servesHtml,
});
export const commandBackgroundWork = commandWorkOver(() => (loadProcessRegistry(), runningScripts.values()), commandServiceWatch.listenOf); // the chat's background line (BGVIS-07)
/** Every chat's servers, running or just ended: the `services` of `GET /api/topics/streaming`. */
export const commandServices = () => (loadProcessRegistry(), servicesOver(serviceRows(runningScripts.values()), serviceRows(recentScripts), commandServiceWatch.listenOf, Date.now()));
/** A chat's `run_command` processes, for `GET /api/processes`. */
export const topicCommandProcesses = (topicId: string) => (loadProcessRegistry(), commandProcessesOf([...runningScripts.values(), ...recentScripts], topicId, commandServiceWatch.listenOf));
/**
 * A chat's processes at work now, for the strip under the chat (chat-live-work):
 * its `run_command`s and the `run_script`s its agent started, with the line each
 * prints and a server's addresses. A person's Run has its own card in the chat.
 */
export const liveCommandsOf = (topicId: string) => (loadProcessRegistry(), [...runningScripts.values()]
  .filter((sp) => sp.status === "running" && !isPersonRun(sp) && !isJobRun(sp) && (sp.cmd?.topicId ?? sp.agentRun?.topicId) === topicId)
  .map((sp) => ({
    processId: sp.processId, name: sp.scriptName, command: sp.command, startedAt: sp.startedAt,
    lastLine: lastLineOf(sp), listen: commandServiceWatch.listenOf(sp.processId) ?? [], wakes: !!sp.cmd?.wake,
  })));

/**
 * Is this task of the attention subject a chat's server now (BGVIS-09): its
 * shell runs and its tree listens. The CLI's id links them: the `ID:` its Bash
 * answers with (the shell row's `shellId`) is the hook's `backgroundTaskId` and
 * the `task_id` keying the chat's task map (`claude-cli-2.1.282-background-work.ndjson`).
 * Shells are never persisted: a registry not yet loaded holds none.
 */
export function isChatServerTask(subject: string, taskId: string): boolean {
  const topicId = topicIdOfSubject(subject);
  if (!topicId) return false;
  for (const sp of runningScripts.values()) {
    if (sp.shell?.topicId === topicId && sp.shell.shellId === taskId) return sp.status === "running" && !!commandServiceWatch.listenOf(sp.processId)?.length;
  }
  return false;
}

/**
 * Where a session stands with the wakes its commands owe it: `running` while a
 * command that will wake it still runs, `wake-queued` once one has ended, from
 * then until the turn its row opens is over, `none` otherwise. A wake the route
 * refused for good waits for the next boot and counts as nothing: counted as
 * queued, it held a goal on a wake that could not come before a restart.
 * `ownWake`: the process whose wake opened the turn now ending, which that
 * turn's end must not wait for (`routes/chat.ts`).
 *
 * The goal loop and the board dispatcher read it beside the CLI's own
 * background work (`backgroundOfTurn`): an agent sent to `run_command` for a
 * long wait ends its turn on it, and a goal that counted it as nothing judged
 * that turn, nudged over the running command, and paused as stalled before
 * the wake came; a card spent an attempt and was parked.
 */
export type CommandWakeState = "running" | "wake-queued" | "none";
export function commandWakeState(sessionKey: string, ownWake?: string): CommandWakeState {
  loadProcessRegistry();
  for (const sp of runningScripts.values()) if (sp.cmd?.wake && sp.cmd.sessionKey === sessionKey) return "running";
  return recentScripts.some((sp) => sp.cmd?.wake && !sp.wakeFailed && sp.cmd.sessionKey === sessionKey && sp.processId !== ownWake)
    ? "wake-queued" : "none";
}

/**
 * Stop a `run_command`. Marked first, so whichever road sees the exit closes
 * it as stopped and wakes nobody. The group too: late forks are in it, not in
 * the descendants snapshot. `proc.exited` (or `pollPidExit`) closes the row.
 */
export function stopCommand(sp: ScriptProcess): void {
  if (!sp.cmd) return;
  const group = commandProcessGroup(sp.processId);
  if (group) {
    void closeCommandProcessGroup(group, commandGroupHooks);
    return;
  }
  sp.cmd.stopped = true;
  sp.cmd.wake = false;
  saveState();
  if (!sp.pid || !isPidAlive(sp.pid)) finishCommand(sp);
  else void killProcessTree(sp.pid, 5000, { group: true });
}

/** Closes the command rows whose stop failed and whose process is gone since. True when a row closed. */
export function settleDeadStopFailedCommands(): boolean {
  let closedAny = false;
  for (const sp of [...runningScripts.values()]) {
    if (sp.status !== "running" || !sp.cmd?.stopFailed || sp.cmd.closing) continue;
    if (sp.pid && isPidAlive(sp.pid)) continue;
    finishCommand(sp);
    if (sp.status !== "running") closedAny = true;
  }
  return closedAny;
}

function processForGroup(processId: string): ScriptProcess | undefined {
  return runningScripts.get(processId) || recentScripts.find((sp) => sp.processId === processId);
}

function publishGroupChange(sp: ScriptProcess): void {
  saveState();
  if (_broadcastCtx) {
    broadcastScriptsUpdate(_broadcastCtx);
    if (sp.cmd) pushBackgroundChanged(_broadcastCtx, sp.cmd);
    else if (sp.agentRun) pushBackgroundChanged(_broadcastCtx, sp.agentRun);
  }
}

export const commandGroupHooks = createCommandGroupHooks<ScriptProcess>({
  find: processForGroup,
  publish: publishGroupChange,
  finishCommand,
  finishOther(sp) {
    sp.proc = null;
    runningScripts.delete(sp.processId);
    addToRecent(sp);
  },
});
configureCommandGroupLifecycle(commandGroupHooks, loadProcessRegistry);

/**
 * A stopped sub-agent's chat: the commands it left running that would wake it
 * are stopped with it. A wake of one already over is refused at delivery
 * (`wakeVerdict`). Returns how many it stopped.
 */
export function stopCommandWakesOf(sessionKey: string): number {
  loadProcessRegistry();
  let stopped = 0;
  for (const sp of [...runningScripts.values()]) {
    if (sp.cmd?.wake && sp.cmd.sessionKey === sessionKey) { stopCommand(sp); stopped++; }
  }
  return stopped;
}

/**
 * A finished sub-agent's chat: the commands it left running with `wake: false`
 * (servers, watchers) nobody will ever read or stop are closed. Commands that
 * wake the chat stay: they are owed work, not orphans. Returns how many it stopped.
 */
export function stopQuietCommandsOf(sessionKey: string): number {
  loadProcessRegistry();
  let stopped = 0;
  for (const sp of [...runningScripts.values()]) {
    if (sp.cmd && !sp.cmd.wake && !sp.cmd.stopped && sp.cmd.sessionKey === sessionKey) { stopCommand(sp); stopped++; }
  }
  return stopped;
}

/** Every session a command still owes a wake: the goals that wait again after a restart. */
export function sessionsAwaitingCommandWake(): string[] {
  loadProcessRegistry();
  const keys = new Set<string>();
  for (const sp of [...runningScripts.values(), ...recentScripts]) if (sp.cmd?.wake && !sp.wakeFailed) keys.add(sp.cmd.sessionKey);
  return [...keys];
}

/** Hand a finished command's wake to `process-exit-wake.ts`. */
export function requestWakeFor(sp: ScriptProcess): void {
  const cmd = sp.cmd;
  if (!cmd?.topicId) return;
  const ended = sp.completedAt ? Date.parse(sp.completedAt) : Date.now();
  requestProcessExitWake({
    processId: sp.processId,
    topicId: cmd.topicId,
    label: sp.scriptName,
    exitCode: sp.exitCode ?? null,
    ...(cmd.timedOut && cmd.capMinutes ? { timedOutAfterMinutes: cmd.capMinutes } : {}),
    startedAt: sp.startedAt,
    durationMs: ended - Date.parse(sp.startedAt),
    lines: sp.output.slice(-WAKE_TAIL_LINES),
    settle: () => { cmd.wake = false; saveState(); },
    owed: () => cmd.wake,
    fail: () => { sp.wakeFailed = true; },
  });
}

/**
 * A live turn of the session that owns the command read its end: a
 * `wait_for_process` answer ('exit', or a 'match' on the last lines) or a
 * `read_process_output` that says done, with the status and the code. It
 * ended while no wait was open, so `finishCommand` left the wake owed, and
 * after the turn a second turn opened on an outcome the agent already had.
 * The caller has checked both: the turn is live, and its answer carried the
 * end. Settled only while the wake's row has not gone out: once the wake's own
 * turn runs, it settles at that turn's end (`ProcessExitRequest.settle`).
 */
export function settleWakeReadInTurn(sp: ScriptProcess, sessionKey: string, db: AppContext["db"]): void {
  const cmd = sp.cmd;
  if (!cmd?.wake || cmd.sessionKey !== sessionKey) return;
  if (wakeDelivered(db, sessionKey, sp.processId)) return;
  cmd.wake = false;
  saveState();
}

/**
 * A sub-agent that stops its parent's service and relaunches it without a wake
 * is replacing it, not starting something of its own: the archive of the child
 * at the end of its turn would otherwise stop the parent's server with it.
 * The replacement is matched by name (the same label) against a stopped command
 * of the parent's session; it then belongs to the parent's session and topic.
 */
export function adoptedByParent<T extends { command: string; description?: unknown; sessionKey: string; topicId: string | null; wake: boolean; db: AppContext["db"] }>(o: T): T {
  if (o.wake) return o;
  const child = getSubagentBySessionKey(o.db as never, o.sessionKey);
  // An adopted chat replaces nothing of its parent's: its commands are its own.
  const parentKey = child && !isAdoptedSubagent(o.db as never, child.id) ? child.parentSessionKey : null;
  if (!parentKey) return o;
  const label = commandLabel(o.command, o.description);
  const replaced = [...runningScripts.values(), ...recentScripts].find((sp) =>
    sp.cmd?.stopped && sp.cmd.sessionKey === parentKey && sp.scriptName === label);
  if (!replaced?.cmd) return o;
  return { ...o, sessionKey: parentKey, topicId: replaced.cmd.topicId };
}

/**
 * `run_command`: an arbitrary command, spawned by the server (so a restart of
 * the CLI does not touch it) in its own process group (so Stop reaches every
 * child), with its output going straight into its log file (so a reload of
 * the server does not lose it).
 */
export function startCommandProcess(input: {
  projectPath: string; cwd: string; command: string; description?: unknown;
  sessionKey: string; topicId: string | null; wake: boolean; db: AppContext["db"];
  origin?: "person";
  /** A person clicked Run: a `sudo` of this command may ask them for the password (CHAT-RUN-06). */
  onPassword?: (processId: string, prompt: PasswordPrompt | null) => void;
}): { processId: string; scriptName: string; pid: number | null; startedAt: string; wake: boolean } | null {
  const o = adoptedByParent(input);
  const processId = crypto.randomUUID();
  // A person's run is theirs to end; the cap is for what an agent starts.
  const capMinutes = o.origin === "person" ? 0 : resolveCommandMaxMinutes();
  const argv = commandArgv(o.command, exitPathOf(processId), commandProcessGroupStopPath(processId), process.platform, { markPath: timeoutMarkPathOf(processId), seconds: capMinutes * 60 });
  if (!argv) return null; // no POSIX shell here (Windows)
  // The environment of the agent's own Bash, not the server's: its secrets
  // would reach the log, the panel and the wake row (`lib/agent-env.ts`).
  // Colours off for the agent, whose output goes to a model; on for a person,
  // whose output is drawn under the block with its colours.
  // TOPICS_SESSION_KEY: the chat the command belongs to, as in the agent's own
  // Bash (`providers/native/tools.ts`), so what it starts can work through it.
  const env = augmentEnv(agentBaseEnv(), o.origin === "person"
    ? { FORCE_COLOR: "1", CLICOLOR_FORCE: "1", TOPICS_SESSION_KEY: o.sessionKey }
    : { FORCE_COLOR: "0", NO_COLOR: "1", TOPICS_SESSION_KEY: o.sessionKey });
  if (o.origin === "person") delete env.NO_COLOR;
  // And the core quota that Bash gets when the session is a board card's
  // (`providers/claude-code.ts`): the board sends its builds, tests and
  // installs here. A chat's session gets none, and `env` stays as it is.
  applyJobQuota(o.db, o.sessionKey, env);
  const onPassword = o.origin === "person" ? o.onPassword : undefined;
  let leader: number | null = null;
  const askpass = onPassword ? openRunAskpass(processId, () => leader, onPassword) : null;
  if (askpass) Object.assign(env, askpass.env(env));
  // Before the start: an appending command's file is measured before it writes.
  const stdoutFile = followOf(o.command, o.cwd);
  const logPath = logPathOf(processId);
  const fd = openSync(logPath, "a");
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { cwd: o.cwd, stdin: "ignore", stdout: fd, stderr: fd, detached: true, env });
    leader = proc.pid;
  } catch (error) {
    closeRunAskpass(processId);
    throw error;
  } finally {
    closeSync(fd);
  }
  const startedAt = new Date().toISOString();
  let groupIdentity: ProcessGroupIdentity | null;
  try { groupIdentity = captureProcessGroup(proc.pid); }
  catch (error) { try { proc.kill("SIGKILL"); } catch { /* the leader may already be dead; the original error is rethrown */ } throw error; }
  if (groupIdentity) {
    try {
      registerCommandProcessGroup({
        processId, ownerKey: o.sessionKey, cardId: cardIdForTopic(o.db, o.topicId), topicId: o.topicId,
        pgid: groupIdentity.pgid, leaderPid: groupIdentity.pid,
        leaderStartTime: groupIdentity.startTime, startedAt,
      });
    } catch (error) {
      if (processGroupIdentityMatches(groupIdentity) && processGroupAlive(groupIdentity.pgid)) {
        try { process.kill(-groupIdentity.pgid, "SIGKILL"); } catch { /* the group may already be gone; the original error is rethrown */ }
      }
      throw error;
    }
  }
  const sp: ScriptProcess = {
    processId, scriptName: commandLabel(o.command, o.description), command: o.command, projectPath: o.projectPath,
    status: "running", pid: proc.pid, pidLstart: pidStartTime(proc.pid), startedAt,
    output: [], outputBytes: 0, proc, source: "command",
    cmd: { sessionKey: o.sessionKey, topicId: o.topicId, wake: o.wake && !!o.topicId, ...(capMinutes ? { capMinutes } : {}), ...(o.origin ? { origin: o.origin } : {}), ...stdoutFile },
  };
  runningScripts.set(processId, sp);
  followLog(sp, logPath, 0);
  startFollow(sp);
  saveState();
  if (_broadcastCtx) { broadcastScriptsUpdate(_broadcastCtx); pushBackgroundChanged(_broadcastCtx, sp.cmd!); }
  if (!sp.cmd!.wake) commandServiceWatch.kick(); // it may be a server: its port comes a moment later
  void proc.exited.then(() => finishCommand(sp));
  // `wake` as it will be honoured: a terminal's session has no topic to wake.
  return { processId, scriptName: sp.scriptName, pid: proc.pid, startedAt: sp.startedAt, wake: sp.cmd!.wake };
}

/**
 * A scheduled command (R11): argv, not a shell line, spawned by the server in
 * its own process group like `run_command`, but with its stdin from the job's
 * text, its stderr in a file of its own, no stdout file to follow, and the
 * environment of an agent plus the job's own variables. Its owner key is the
 * job, so no chat's Stop reaches it and `list_processes` never shows it.
 */
export function startJobCommandProcess(o: {
  jobId: string; runId: string; argv: string[]; cwd: string; stdin: string | null;
  env: Record<string, string>; timeoutSec: number;
}): { processId: string; pid: number | null; startedAt: string } {
  const processId = crypto.randomUUID();
  const argv = jobArgv(o.argv, exitPathOf(processId), commandProcessGroupStopPath(processId), timeoutMarkPathOf(processId), o.timeoutSec);
  if (!argv) throw new Error("A scheduled command needs a POSIX shell, which this system does not have.");
  const env = augmentEnv(agentBaseEnv(), { FORCE_COLOR: "0", NO_COLOR: "1", ...o.env, TOPICS_JOB_ID: o.jobId, TOPICS_JOB_RUN_ID: o.runId });
  writeFileSync(stdinPathOf(processId), o.stdin ?? "");
  const logPath = logPathOf(processId);
  const stdinFd = openSync(stdinPathOf(processId), "r");
  const stdoutFd = openSync(logPath, "a");
  const stderrFd = openSync(stderrPathOf(processId), "a");
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { cwd: o.cwd, stdin: stdinFd, stdout: stdoutFd, stderr: stderrFd, detached: true, env });
  } finally {
    closeSync(stdinFd); closeSync(stdoutFd); closeSync(stderrFd);
  }
  const startedAt = new Date().toISOString();
  let groupIdentity: ProcessGroupIdentity | null;
  try { groupIdentity = captureProcessGroup(proc.pid); }
  catch (error) { try { proc.kill("SIGKILL"); } catch { /* the leader may already be dead; the original error is rethrown */ } throw error; }
  if (groupIdentity) {
    try {
      registerCommandProcessGroup({
        processId, ownerKey: `job:${o.jobId}`, cardId: null, topicId: null,
        pgid: groupIdentity.pgid, leaderPid: groupIdentity.pid, leaderStartTime: groupIdentity.startTime, startedAt,
      });
    } catch (error) {
      if (processGroupIdentityMatches(groupIdentity) && processGroupAlive(groupIdentity.pgid)) {
        try { process.kill(-groupIdentity.pgid, "SIGKILL"); } catch { /* the group may already be gone; the original error is rethrown */ }
      }
      throw error;
    }
  }
  const sp: ScriptProcess = {
    processId, scriptName: `job ${o.jobId}`, command: o.argv.join(" "), projectPath: o.cwd,
    status: "running", pid: proc.pid, startedAt, output: [], outputBytes: 0, proc, source: "command",
    cmd: { sessionKey: `job:${o.jobId}`, topicId: null, wake: false, origin: "job", job: { jobId: o.jobId, runId: o.runId } },
  };
  runningScripts.set(processId, sp);
  followLog(sp, logPath, 0);
  saveState();
  if (_broadcastCtx) { broadcastScriptsUpdate(_broadcastCtx); pushBackgroundChanged(_broadcastCtx, sp.cmd!); }
  void proc.exited.then(() => finishCommand(sp));
  return { processId, pid: proc.pid, startedAt };
}

/** Stops a scheduled command's whole group, whether or not the registry still has its row (a lost `scripts.json` must not leave it running). */
export function stopJobCommand(processId: string): void {
  const group = commandProcessGroup(processId);
  if (group) { void closeCommandProcessGroup(group, commandGroupHooks); return; }
  const sp = runningScripts.get(processId);
  if (sp) stopCommand(sp);
}
