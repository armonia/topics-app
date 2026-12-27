/**
 * The Bun side of `commands.test.ts`: the twin of `src/bin/commands_driver.rs`,
 * calling the server's own modules. `DATA_DIR` is set by whoever starts it,
 * before anything is imported.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Database } from "bun:sqlite";

const lib = "../../../server/lib";
const routes = "../../../server/routes";
const process_ = await import(`${lib}/command-process`);
const groups = await import(`${lib}/command-process-groups`);
const state = await import(`${routes}/processes-state`);
const persist = await import(`${routes}/processes-persist`);
const snapshot = await import(`${routes}/processes-snapshot`);
const output = await import(`${routes}/processes-output`);
const commands = await import(`${routes}/processes-commands`);
await import(`${routes}/processes-restore`);

const db = new Database(":memory:");
const ends: unknown[] = [];
const ctx = { db, broadcastToAll: () => {} } as never;

function shown(sp: any) {
  return { ...snapshot.publicRow(sp), output: sp.output, pendingLine: sp.pendingLine ?? "", ...(sp.cmd ? { wake: sp.cmd.wake } : {}) };
}
function lists() {
  persist.loadProcessRegistry();
  return { running: [...state.runningScripts.values()].map(shown), recent: state.recentScripts.map(shown) };
}
const find = (id: string) => state.runningScripts.get(id) ?? state.recentScripts.find((s: any) => s.processId === id);
const attempt = (work: () => unknown) => { try { return work() ?? null; } catch (e) { return { error: (e as Error).message }; } };

async function answer(op: string, a: any): Promise<unknown> {
  switch (op) {
    case "argv": {
      const cap = a.capSeconds === undefined ? undefined : { markPath: "/m/mark", seconds: a.capSeconds };
      return {
        has: process_.hasCommandShell(a.platform),
        command: process_.commandArgv(a.command, "/e/exit", "/s/stop", a.platform, cap),
        job: process_.jobArgv(a.argv, "/e/exit", "/s/stop", "/t/timeout", a.timeout, a.platform),
        group: process_.commandGroupArgv(a.argv, "/s/stop", a.platform),
        handler: process_.WATCHDOG_TERM_HANDLER,
      };
    }
    case "exitCode": return process_.readExitCode(a.path);
    case "endedWhileAway": return attempt(() => process_.endedWhileAway(a.exit, a.log, a.startedAt));
    case "confine": return process_.confineCommandCwd(a.root, a.cwd);
    case "readopt": return persist.readoptVerdict({ pid: a.pid, pidLstart: a.pidLstart ?? undefined, probe: () => a.live ?? undefined });
    case "stopPath": return groups.commandProcessGroupStopPath(a.id);
    case "listGroups": return groups.listCommandProcessGroups();
    case "register": return attempt(() => { groups.registerCommandProcessGroup(a); return "ok"; });
    case "forget": groups.forgetCommandProcessGroup(a.id); return "ok";
    case "forgetIfGone": return groups.forgetCommandProcessGroupIfGone(a.id);
    case "capture": return attempt(() => groups.captureProcessGroup(a.pid));
    case "alive": return groups.processGroupAlive(a.pgid);
    case "close": {
      const group = groups.commandProcessGroup(a.id);
      return group ? await groups.closeCommandProcessGroup(group) : null;
    }
    case "load": return lists();
    case "lists": return lists();
    case "flush":
      persist.flushState();
      return attempt(() => JSON.parse(readFileSync(persist.persistPath(), "utf8")));
    case "attach": state.setBroadcastCtx(ctx); return "ok";
    case "save": persist.saveState(); return "ok";
    case "hook": {
      if (a.stopped === undefined) commands.commandGroupHooks.onRetiring!(a.group);
      else commands.commandGroupHooks.onSettled!(a.group, a.stopped);
      return lists();
    }
    case "append": { const sp = find(a.id); if (sp) output.appendOutput(sp, a.text, !!a.whole); return lists(); }
    case "toRecent": {
      const sp = state.runningScripts.get(a.id);
      if (sp) { state.runningScripts.delete(a.id); output.addToRecent(sp); }
      return lists();
    }
    case "forgotten": return state.forgottenEnds.get(a.id) ?? null;
    case "wakeState": return commands.commandWakeState(a.session, a.own ?? undefined);
    case "awaiting": return commands.sessionsAwaitingCommandWake();
    case "live": return commands.liveCommandsOf(a.topic);
    case "owned": return {
      scripts: snapshot.listOwnedScripts(),
      sessions: snapshot.listSessionOwnedProcesses(),
      running: snapshot.listRunningScriptPids(),
      unowned: snapshot.listUnownedScriptPids(),
    };
    case "settleDead": return commands.settleDeadStopFailedCommands();
    case "listenJobs": commands.setJobCommandEndListener((end: unknown) => ends.push(end)); return "ok";
    case "jobEnds": return ends;
    case "run": {
      const started = attempt(() => commands.startCommandProcess({
        projectPath: a.cwd, cwd: a.cwd, command: a.command, description: a.description, sessionKey: a.session,
        topicId: a.topic ?? null, wake: !!a.wake, db: db as never, ...(a.origin ? { origin: a.origin } : {}),
      })) as any;
      return started?.processId ? { processId: started.processId, pid: started.pid, wake: started.wake, name: started.scriptName } : started;
    }
    case "job": {
      const started = attempt(() => commands.startJobCommandProcess({ ...a, stdin: a.stdin ?? null, env: a.env ?? {} })) as any;
      return started?.processId ? { processId: started.processId, pid: started.pid } : started;
    }
    case "stop": {
      const sp = find(a.id);
      if (sp) commands.stopCommand(sp);
      const group = groups.commandProcessGroup(a.id);
      if (group) await groups.closeCommandProcessGroup(group);
      return "ok";
    }
    case "wait": {
      for (let i = 0; i < 600 && state.runningScripts.has(a.id); i++) await Bun.sleep(50);
      const sp = find(a.id);
      return sp ? shown(sp) : null;
    }
    case "stderr": return attempt(() => readFileSync(persist.stderrPathOf(a.id), "utf8"));
    case "dir": return persist.getPersistDir();
    default: return { error: `unknown op ${op}` };
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { op, args } = JSON.parse(line);
  const value = await answer(op, args ?? {}).catch((e) => ({ error: (e as Error).message }));
  process.stdout.write(`@@${JSON.stringify({ value: value === undefined ? null : value })}\n`);
}
process.exit(0);
