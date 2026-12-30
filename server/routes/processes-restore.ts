import { existsSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { readJsonStateFile } from "../lib/state-file";
import { readFileEnd } from "../lib/file-tail";
import { commandProcessGroup } from "../lib/command-process-groups";
import { commandLife } from "../schedule/command-life";
import { watchPidExits } from "../lib/pid-liveness";
import { commandServiceWatch, finishCommand, requestWakeFor } from "./processes-commands";
import { addToRecent, flushPendingLine, followLog, rememberEnd, resumeFollow } from "./processes-output";
import { flushState, getPersistDir, logPathOf, persistPath, pidStartTime, readoptVerdict, saveState, setRegistryRestore } from "./processes-persist";
import { broadcastScriptsUpdate } from "./processes-snapshot";
import { MAX_OUTPUT_BYTES, type PersistedScript, type ScriptProcess, forgottenEnds, recentScripts, runningScripts, _broadcastCtx } from "./processes-state";

// ── Restore of the persisted registry ────────────────────────────────────────

/**
 * The process's log file back into its buffer: its last MAX_OUTPUT_BYTES, read
 * without reading the rest (`readFileEnd`), a trailing line without its newline
 * kept pending (a live command may be in the middle of it). Returns the file's
 * size, which is where a tail resumes, or null when there is no file.
 */
function loadLogFile(sp: ScriptProcess): number | null {
  try {
    const end = readFileEnd(logPathOf(sp.processId), MAX_OUTPUT_BYTES);
    if (!end) return null;
    const lines = end.text.split("\n");
    sp.pendingLine = lines.pop() ?? "";
    sp.output = lines;
    sp.outputBytes = end.text.length;
    return end.size;
  } catch {
    return null;
  }
}

/**
 * A scheduled command is adopted on the identity of its process group (R12),
 * never on `ps -o lstart` with a short timeout: under swap that probe fails
 * and a live command was read as dead and started a second time. A group whose
 * identity cannot be read is kept, not closed.
 */
function adoptionVerdict(r: PersistedScript): "adopt" | "dead" {
  if (r.cmd?.origin === "job") return commandLife(commandProcessGroup(r.processId)) === "dead" ? "dead" : "adopt";
  return readoptVerdict({ pid: r.pid, pidLstart: r.pidLstart, probe: pidStartTime });
}

/**
 * A run the list has dropped, rebuilt from its remembered end and its log on
 * disk (CMDRUN-08). The row is for reading only: it is not put back in the registry.
 */
export function recallScript(processId: string): ScriptProcess | undefined {
  const end = forgottenEnds.get(processId);
  if (!end?.owner) return undefined;
  const { projectPath, scriptName, origin, capStopMinutes, follows } = end.owner;
  const sp: ScriptProcess = {
    processId, scriptName, command: "", projectPath, status: end.status, exitCode: end.exitCode,
    ...(end.stopped ? { stopped: true } : {}),
    startedAt: end.startedAt, completedAt: end.completedAt, pid: null, proc: null, output: [], outputBytes: 0,
    cmd: {
      sessionKey: "", topicId: null, wake: false,
      ...(origin ? { origin } : {}),
      ...(capStopMinutes ? { timedOut: true, capMinutes: capStopMinutes } : {}),
      ...(follows ? { follow: { path: follows, from: 0 } } : {}),
    },
  };
  if (loadLogFile(sp) === null) {
    sp.output = ["[log no longer on disk: only the outcome is known]"];
    sp.outputBytes = sp.output[0]!.length;
  }
  flushPendingLine(sp);
  return sp;
}

function loadState() {
  // A save still waiting in its coalescing window must be on disk before the file is read.
  flushState();
  // A torn file is logged and kept aside, not dropped in silence (lib/state-file.ts).
  const data = readJsonStateFile(persistPath(), "processes") as { running?: unknown; recent?: unknown; ended?: unknown } | null;
  if (!data) return;
  try {

    if (Array.isArray(data.ended)) for (const end of data.ended) rememberEnd(end);

    // Restore recent scripts (completed ones)
    if (Array.isArray(data.recent)) {
      for (const r of data.recent) {
        const sp: ScriptProcess = {
          ...r,
          ...(r.cmd ? { cmd: { ...r.cmd, closing: false } } : {}),
          output: [],
          outputBytes: 0,
          proc: null,
        };
        loadLogFile(sp);
        flushPendingLine(sp);
        recentScripts.push(sp);
        if (sp.cmd?.wake) requestWakeFor(sp);
      }
    }

    // For "running" scripts from a previous server session:
    // Check if the PID is still alive. If yes, re-adopt; if no, mark as error.
    // Commands found dead are closed AFTER the loop: `finishCommand` saves the
    // registry, and a save from inside the loop wrote a `scripts.json` without
    // the rows not yet reached, which the next reload then lost.
    const endedCommands: ScriptProcess[] = [];
    if (Array.isArray(data.running)) {
      for (const r of data.running as PersistedScript[]) {
        if (adoptionVerdict(r) === "adopt") {
          // Process is still alive — re-track it (we can't re-capture stdout,
          // but we can track its PID for port detection and stop)
          const sp: ScriptProcess = {
            ...r,
            ...(r.cmd ? { cmd: { ...r.cmd, closing: false } } : {}),
            status: "running",
            output: [],
            outputBytes: 0,
            proc: null, // We don't have the handle, but we have the PID
          };
          const logBytes = loadLogFile(sp);
          if (logBytes === null) {
            sp.output = ["[server restarted: previous output lost]"];
            sp.outputBytes = 40;
          }
          runningScripts.set(r.processId, sp);
          // A command's log is written by the command itself, so what it printed
          // while the server was down is in the file: follow it from there on.
          // The same for the file it sends its stdout to.
          if (sp.cmd) { followLog(sp, logPathOf(sp.processId), logBytes ?? 0); resumeFollow(sp); }
          if (sp.cmd && !sp.cmd.wake) commandServiceWatch.kick();

          // Poll for exit in background
          pollPidExit(sp);
        } else if (r.cmd) {
          // A command that ended while the server was down: its log and its
          // exit file say how, and the topic may still be owed its wake.
          const sp: ScriptProcess = { ...r, status: "running", output: [], outputBytes: 0, proc: null };
          if (sp.cmd) sp.cmd.closing = false;
          loadLogFile(sp);
          resumeFollow(sp);
          runningScripts.set(r.processId, sp);
          endedCommands.push(sp);
        } else {
          // Process died while server was down
          const sp: ScriptProcess = {
            ...r,
            status: "error",
            completedAt: r.completedAt || new Date().toISOString(),
            exitCode: r.exitCode ?? -1,
            output: [],
            outputBytes: 0,
            proc: null,
          };
          loadLogFile(sp);
          addToRecent(sp);
        }
      }
    }
    for (const sp of endedCommands) finishCommand(sp, { foundDead: true });

    // Cleanup old log files for completed processes older than 7 days. Not
    // those of a command closed at this boot, however old (the server was off
    // a week): they go at the next sweep, once its row is closed.
    const closedNow = new Set(endedCommands.map((sp) => sp.processId));
    try {
      const scriptsDir = join(getPersistDir(), "scripts");
      if (existsSync(scriptsDir)) {
        const now = Date.now();
        const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
        for (const file of readdirSync(scriptsDir)) {
          // `.exit` is a command's exit code, beside its log (`command-process.ts`).
          if (!/\.(log|exit|err|in|timeout)$/.test(file)) continue;
          const processId = file.replace(/\.(log|exit|err|in|timeout)$/, '');
          // Keep logs for running processes
          if (runningScripts.has(processId) || closedNow.has(processId)) continue;
          // A job's process the registry lost track of but whose group still lives keeps its files: the engine closes its run from them.
          if (commandProcessGroup(processId)) continue;
          // Check if recent (or dropped from the list but still readable) and not old
          const recent = recentScripts.find(s => s.processId === processId) ?? forgottenEnds.get(processId);
          if (recent?.completedAt && (now - new Date(recent.completedAt).getTime()) < SEVEN_DAYS) continue;
          // Remove old log
          try { unlinkSync(join(scriptsDir, file)); } catch { /* best-effort cleanup: the log may already be gone, the next sweep retries */ }
        }
      }
    } catch { /* best-effort cleanup: an unreadable scripts dir is retried at the next sweep */ }
  } catch (err) {
    console.error(`[processes] restoring the registry from ${persistPath()} failed:`, err);
  }
}

/**
 * A re-adopted row has no handle whose exit it could wait on: its pid is checked
 * every 3 s, all rows in one round with one probe (`watchPidExits`), where each
 * row used to run its own synchronous `ps` and stop the loop with it.
 */
const pollPidExit = watchPidExits<ScriptProcess>({
  everyMs: 3000,
  pidOf: (sp) => sp.pid,
  settled: (sp) => !!sp.cmd && sp.status !== "running", // a Stop already closed it
  onGone: (sp) => {
    if (sp.cmd) { finishCommand(sp); return; }
    sp.status = "done";
    sp.completedAt = new Date().toISOString();
    sp.proc = null;
    runningScripts.delete(sp.processId);
    addToRecent(sp);
    saveState();
    if (_broadcastCtx) broadcastScriptsUpdate(_broadcastCtx);
  },
});

setRegistryRestore(loadState);
