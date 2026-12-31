/**
 * The same case asked to Bun's code (`bunAnswer`) and to the Rust driver
 * (`src/bin/processes_driver.rs`), for `processes.test.ts`.
 */
import { join } from "node:path";
import { runBounded } from "../../../scripts/lib/git/bounded-spawn";
import { sweepFleetNice, parseNiceTable } from "../../../server/lib/fleet-nice-sweep";
import { createPidLiveness, procStatState } from "../../../server/lib/pid-liveness";
import { processExitLastLine, processExitText, wakeOwedAtExit } from "../../../server/lib/process-exit-wake";
import {
  normalizeProcessReaperSetting, parseElapsed, parseProcessReaperSettings, parsePsRows, planProcessReap, protectedPids,
} from "../../../server/lib/process-reaper";
import { getDescendantPids, getPidStartTimes, killProcessTreeWith } from "../../../server/lib/process-tree";
import { awaitProcess, clampWaitTimeout, closeWatchesOfSession, compileUntil, isWatchedBySession, openWatch, watchesForProcess } from "../../../server/lib/process-wait";
import { bridgeImplementationFromProcess, identifyBridgeProcess, parseElapsed as bridgeElapsed } from "../../../server/lib/pty-bridge-process";
import { shellExecText } from "../../../scripts/lib/shell-exec-text";
import { recordServerSpawn, serverSpawnCounts } from "../../../scripts/lib/bridge/spawn-metrics";
import { formatTerminalKillLog, recordedExitCode } from "../../../server/lib/terminal-kill";
import { formatCensus } from "../../../server/services/orphan-census";
import { createProcessReaper, parseLsofCwd } from "../../../server/services/process-reaper";
import { probeBinaryPath } from "../../../server/utils/executable";

const sorted = (v: Iterable<number>) => [...v].sort((a, b) => a - b);
const byPid = <T>(o: Record<string, T> | undefined) => new Map(Object.entries(o ?? {}).map(([k, v]) => [Number(k), v]));

function reaperDeps(w: any, events: string[]) {
  let pass = 0;
  return {
    settings: () => parseProcessReaperSettings(w.settings),
    snapshot: () => w.ps ?? null,
    ownPid: w.ownPid,
    ownUid: w.ownUid,
    trackedPids: () => w.trackedPids ?? [],
    protectedPorts: () => w.protectedPorts ?? [],
    listeners: async () => w.listeners ?? [],
    cwdExists: async () => byPid<boolean>(w.cwdExists),
    establishedTcp: async () => byPid<number>(w.establishedTcp),
    swapPercent: async () => w.swap?.[pass++] ?? null,
    kill: (pid: number, signal: string) => {
      if ((w.gone ?? []).includes(pid)) throw new Error("gone");
      events.push(`kill ${pid} ${signal}`);
    },
    stillSame: (pid: number) => (w.stubborn ?? []).includes(pid),
    sleep: async () => {},
    graceMs: 0,
    log: (m: string) => { events.push(m); },
  };
}

export async function bunAnswer(fn: string, a: any[]): Promise<unknown> {
  switch (fn) {
    case "shellExecText": return shellExecText(a[0]);
    case "killLog": return formatTerminalKillLog(a[0]);
    case "recordedExitCode": return recordedExitCode(a[0], a[1]);
    case "parsePsRows": return parsePsRows(a[0]);
    case "parseElapsed": return parseElapsed(a[0]);
    case "parseSettings": return parseProcessReaperSettings(a[0]);
    case "normalizeSetting": return normalizeProcessReaperSetting(a[0]);
    case "plan": {
      const w = a[0];
      const facts = {
        rows: parsePsRows(w.ps), ownPid: w.ownPid, ownUid: w.ownUid, trackedPids: w.trackedPids ?? [], protectedPorts: w.protectedPorts ?? [],
        listeners: w.listeners ?? [], settings: parseProcessReaperSettings(w.settings),
      };
      const targets = planProcessReap({ ...facts, cwdExists: byPid<boolean>(w.cwdExists), establishedTcp: byPid<number>(w.establishedTcp), swapSamples: w.swapSamples ?? [] });
      return { shield: sorted(protectedPids(facts)), targets };
    }
    case "reaperPasses": {
      const events: string[] = [];
      const reaper = createProcessReaper(reaperDeps(a[0], events) as never);
      const results = [];
      for (let i = 0; i < a[1]; i++) results.push(await reaper.pass());
      return { results, events };
    }
    case "parseLsofCwd": return [...parseLsofCwd(a[0])];
    case "bridgeElapsed": return bridgeElapsed(a[0]);
    case "bridgeImplementation": return bridgeImplementationFromProcess(a[0], a[1]);
    case "identifyBridge": {
      const run = async (cmd: string, args: string[]) => {
        const out = a[0][`${cmd === "ps" ? "ps" : "lsof"} ${args.join(" ")}`];
        if (out === undefined) throw new Error("failed");
        return out;
      };
      return identifyBridgeProcess(a[1], { run: run as never, selfPid: a[2], now: () => a[3], platform: "linux" });
    }
    case "clampWaitTimeout": return clampWaitTimeout(a[0]);
    case "compileUntil": {
      try {
        const re = compileUntil(a[0]);
        return re ? { matches: (a[1] as string[]).map((s) => re.test(s)) } : { none: true };
      } catch (e) {
        return { error: (e as Error).message.split(" (")[0] };
      }
    }
    case "awaitProcess": {
      const slices = [...a[0].slices];
      let now = 0;
      return awaitProcess({
        read: () => ({ output: "", offset: 0, done: false, status: "", ...(slices.length > 1 ? slices.shift() : slices[0]) }),
        until: a[0].until ? compileUntil(a[0].until) : undefined,
        timeoutMs: a[0].timeoutMs,
        now: () => now,
        sleep: async (ms) => { now += ms; },
      });
    }
    case "procStatState": return procStatState(a[0]);
    case "liveness": {
      const w = a[0];
      let n = 0;
      const liveness = createPidLiveness({
        probe: (pid) => { if ((w.dead ?? []).includes(pid)) throw new Error("ESRCH"); },
        ...(w.procState ? { procState: (pid: number) => w.procState[pid] ?? null } : {}),
        psStates: async () => (w.listings?.[n] ? byPid<string>(w.listings[n++]) : (n++, null)),
      });
      const out = [];
      for (const step of a[1]) out.push(step.alive !== undefined ? liveness.isPidAlive(step.alive) : [...await liveness.livePids(step.live)]);
      return out;
    }
    case "parseNiceTable": return parseNiceTable(a[0]);
    case "niceSweep": {
      const demoted: number[] = [];
      const count = await sweepFleetNice({
        readTable: async () => (a[0] === null ? null : parseNiceTable(a[0])),
        cliPids: () => a[1], demote: (pid) => { demoted.push(pid); }, keep: new Set([process.pid]),
      });
      return { count, demoted };
    }
    case "processExitText": return processExitText(a[0]);
    case "processExitLastLine": return processExitLastLine(a[0]) ?? null;
    case "wakeOwedAtExit": return wakeOwedAtExit(a[0]);
    case "spawnMetrics": {
      for (const e of a[0]) recordServerSpawn(e.kind, e.cause, e.at);
      return serverSpawnCounts(a[1]);
    }
    case "runBounded": {
      const r = await runBounded(a[0], { timeoutMs: 30_000, stderr: "pipe", ...a[1] });
      return { spawnError: null, ...r };
    }
    case "killTree": {
      const w = a[0];
      let reads = 0;
      const signals: [number, string][] = [];
      let later: (() => unknown) | undefined;
      await killProcessTreeWith(a[1], 0, {
        descendants: async () => { if (!w.descendants) throw new Error("no table"); return new Set<number>(w.descendants); },
        startTimes: async () => byPid<string>(w.startTimes?.[reads++]),
        signal: (pid, sig) => { signals.push([pid, sig]); },
        defer: (f) => { later = f; return {}; },
      }, { group: a[2] });
      await later?.();
      return signals;
    }
    case "descendants": return sorted(await getDescendantPids(a[0], { fresh: true }));
    case "startTimes": return [...await getPidStartTimes(a[0])].sort((x, y) => x[0] - y[0]);
    case "probe": return probeBinaryPath(a[0]);
    case "formatCensus": return formatCensus(a[0]);
    case "watches": {
      const one = openWatch({ processId: "p1", label: "label", until: "ready", sessionKey: "s1", timeoutMs: 1_000, now: () => 0 });
      const two = openWatch({ processId: "p1", label: "other", timeoutMs: 1_000, now: () => 5 });
      const out: unknown[] = [watchesForProcess("p1"), isWatchedBySession("p1", "s1"), one.watch.expiresAt];
      closeWatchesOfSession("s1");
      out.push(watchesForProcess("p1"), watchesForProcess("none"));
      two.close();
      return out;
    }
    default: throw new Error(`unknown function ${fn}`);
  }
}

export function startDriver(env: Record<string, string | undefined> = process.env) {
  const bin = join(import.meta.dir, "../target/release/processes_driver");
  const child = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: env as Record<string, string> });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async ask(fn: string, args: unknown[]): Promise<unknown> {
      child.stdin.write(`${JSON.stringify({ fn, args })}\n`);
      await child.stdin.flush();
      let end: number;
      while ((end = buffered.indexOf("\n")) < 0) {
        const next = await reader.read();
        if (next.done) throw new Error(`driver closed on ${fn}`);
        buffered += decoder.decode(next.value, { stream: true });
      }
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return JSON.parse(line);
    },
    async stop() {
      child.stdin.end();
      await child.exited;
    },
  };
}
