/**
 * The two sides of the `processes` parity: `runRust` asks the Rust driver,
 * `runBun` answers the same cases with the server's own TypeScript.
 */
import { Database } from "bun:sqlite";
import { setSystemTime } from "bun:test";
import { join } from "node:path";
import * as atc from "../../server/lib/agent-tool-children";
import { parseLsofStdout, frozenNoteLine } from "../../server/lib/background-shell-output";
import { captureWithDeadline } from "../../server/lib/bounded-capture";
import { BridgeCreateAcks } from "../../server/lib/bridge-create-ack";
import { bridgeWatchdogStep } from "../../server/lib/bridge-watchdog";
import { weightOf } from "../../server/lib/child-weight";
import { closeClaimConflicts } from "../../server/lib/close-claim";
import { commandLabel, commandWorkOver, pushBackgroundChanged } from "../../server/lib/command-background";
import { stdoutTargetOf } from "../../server/lib/command-redirect";
import * as runs from "../../server/lib/command-runs";
import * as services from "../../server/lib/command-services";
import { isTopicsSpawned } from "../../server/lib/ghost-script";
import { countLosses, lostUncommitted, parseDbTime, snapshotUncommitted } from "../../server/lib/lifecycle-losses";
import * as terms from "../../server/lib/live-terminals";
import { liveWorkRows } from "../../server/lib/live-work";
import { loadTopLine, parsePs, topGroups } from "../../server/lib/load-top";
import { decideOffload, parseOffloadGuardConfig } from "../../scripts/lib/offload-guard";
import { pinnedBunPath } from "../../server/lib/pinned-bun-path";
import { choosePtyBridgeCommand, newestFileMtime } from "../../server/lib/pty-bridge-selection";
import { describeLeftovers, sweepRunLeftovers } from "../../server/lib/run-leftovers";
import { decideRemoteSpawn, localPlaceOf } from "../../server/lib/subagent-remote-decision";
import { pickNodeForChild, startRemoteChildRun } from "../../server/lib/subagent-remote-run";
import { outsidePeersOf, parseEstablishedPeers } from "../../server/lib/tree-network-peers";
import { createXpcAttribution, installRootOf, looksLikeAppExecutable, parseLaunchctlServices } from "../../server/lib/xpc-attribution";
import { createSwapFreezer, oneLine, pickVictim, thawReason } from "../../server/services/swap-freeze";
import { createSwapFreezeLedger } from "../../server/services/swap-freeze-ledger";

export type Case = { op: string; args: any };

export async function runRust(cases: Case[]): Promise<any[]> {
  const bin = join(import.meta.dir, "target/debug/parity_processes");
  const proc = Bun.spawn([bin], { stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(`rust driver failed: ${err}`);
  return JSON.parse(out);
}

const numbered = <T>(o: Record<string, T>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v] as const));
const listenOf = (listen: Record<string, any>) => (id: string) => listen[id];

async function liveTerminals(a: any) {
  const answers: Record<string, any[]> = structuredClone(a.answers);
  const calls: Record<string, unknown[]> = {};
  const log: string[] = [];
  let now = 0;
  if (a.socket) process.env.TOPICS_TMUX_SOCKET = a.socket;
  else delete process.env.TOPICS_TMUX_SOCKET;
  const run: terms.Runner = async (file, args) => {
    const name = file.split("/").pop()!;
    (calls[name] ??= []).push(args.filter((x) => !x.includes("Terminal")));
    const next = answers[name]?.shift() ?? "";
    if (next && typeof next === "object") throw Object.assign(new Error(next.error.message ?? ""), next.error);
    return next;
  };
  const service = terms.createLiveTerminals({
    run, now: () => now, sources: { tmux: true, terminal: true }, log: (m, e) => log.push(e ? `${m} ${(e as Error).message}` : m),
    topics: () => a.topics, topicsScreen: async (id) => (id === "s1" ? "screen" : null), topicsSend: (id) => id === "s1",
  });
  const out: unknown[] = [];
  for (const step of a.steps) {
    now = step.now ?? 0;
    if (step.do === "list") {
      const rows = await service.list({ force: step.force });
      const read = service.terminalAppRead();
      out.push({ rows: structuredClone(rows), read });
      // The background read of this list, over before the next step.
      await Bun.sleep(5);
    } else if (step.do === "screen") out.push(await service.screen(step.id));
    else {
      try { out.push(await service.send(step.id, step.text ?? "", { enter: step.enter ?? true })); }
      catch (e) { out.push({ refused: (e as Error).message }); }
    }
  }
  delete process.env.TOPICS_TMUX_SOCKET;
  return { out, calls, log };
}

async function freezer(a: any) {
  let now = 0, table: any = [], footprint = 0, sessions: any[] = [], natives: any[] = [], roles: any = {};
  let lstart: Record<string, string> = {}, mute = new Set<string>(), peers: number[] = [], xpc: number[] = [], inFlight: number | null = null;
  let trace: unknown[] = [];
  const stopped = new Set<number>();
  let file: string | null = null;
  const ledger = createSwapFreezeLedger({ read: () => file, write: (t: string) => { file = t; }, log: () => {} });
  const traced = {
    ...ledger,
    begin: (t: any) => { trace.push(["begin", t]); ledger.begin(t); },
    addBatch: (id: string, b: any) => { trace.push(["batch", id, b]); ledger.addBatch(id, b); },
    release: (id: string) => { trace.push(["release", id]); ledger.release(id); },
  };
  const sf = createSwapFreezer({
    now: () => now,
    processTable: async () => (mute.has("table") ? null : table),
    footprintKB: () => footprint,
    residentKB: () => footprint / 2,
    lstartOf: async (pids) => (mute.has("lstart") ? null : new Map(pids.flatMap((p) => (lstart[p] ? [[p, lstart[p]!] as const] : [])))),
    statOf: async (pids) => (mute.has("stat") ? null : new Map(pids.flatMap((p) => (lstart[p] ? [[p, stopped.has(p) ? "T" : "S"] as const] : [])))),
    signal: (pid, sig) => {
      trace.push(["signal", pid, sig]);
      const pids = pid < 0 ? atc.groupMembers(table, -pid) : [pid];
      for (const p of pids) if (sig === "SIGSTOP" && !mute.has("unstoppable")) stopped.add(p); else stopped.delete(p);
    },
    sessions: () => sessions,
    natives: () => natives,
    guardRoles: () => roles,
    xpcServicePids: async () => xpc,
    outsidePeers: async () => (mute.has("peers") ? null : peers),
    ledger: traced,
    log: (line) => trace.push(["log", line]),
    ourWorkInFlight: () => inFlight ?? Number.POSITIVE_INFINITY,
    note: (task, text) => trace.push(["note", task, text]),
    announce: (event) => trace.push(["announce", event]),
    onFreezeTree: (root) => trace.push(["onFreeze", root.pid]),
    onThawTree: (root, ms) => trace.push(["onThaw", root.pid, ms]),
  });
  const out: unknown[] = [];
  for (const step of a.steps) {
    now = step.now ?? now; table = step.table ?? table; footprint = step.footprint ?? footprint;
    sessions = step.sessions ?? sessions; natives = step.natives ?? natives; roles = step.roles ?? roles;
    lstart = step.lstart ?? lstart; peers = step.peers ?? peers; xpc = step.xpc ?? xpc; inFlight = step.inFlight ?? inFlight;
    if (step.mute) mute = new Set(step.mute);
    let result: unknown = null;
    if (step.do === "tick") await sf.tick({ swap: step.swap, held: step.held, brake: step.brake });
    else if (step.do === "release") await sf.release(step.sessionKey);
    else if (step.do === "thawAll") await sf.thawAll("shutdown");
    else if (step.do === "freezable") result = await sf.freezableCommands();
    const session = sessions[0]?.sessionKey ?? "";
    const last = sf.lastActionAt();
    out.push({
      result, trace, views: sf.views(), count: sf.frozenCount(), gb: sf.frozenGB(),
      last: Number.isFinite(last) ? last : null, hold: sf.isHold(session), ms: sf.frozenMsSince(session, 0),
    });
    trace = [];
  }
  return out;
}

async function sqliteRuns(a: any) {
  const db = new Database(a.db);
  const frames: unknown[] = [];
  const ctx = { db, broadcastToAll: (f: unknown) => frames.push(f) } as any;
  const out: unknown[] = [];
  for (const step of a.steps) {
    setSystemTime(new Date(step.now ?? 0));
    try {
      if (step.do === "insert") {
        try { runs.insertRun(db, step.run); out.push(true); } catch { out.push(false); }
      } else if (step.do === "close") out.push(runs.closeRun(db, step.id, step.end));
      else if (step.do === "alive") { runs.noteRunAlive(db, step.id, step.now); out.push(null); }
      else if (step.do === "lastOutput") out.push(runs.runLastOutputAt(db, step.id));
      else if (step.do === "latest") out.push(runs.latestRuns(db, step.sessionKey, step.messageId));
      else if (step.do === "registry") { runs.closeRegistryRun(ctx, step.row); out.push(null); }
      else { runs.closeLostRun(ctx, step.run); out.push(null); }
    } finally { setSystemTime(); }
  }
  db.close();
  return { out, frames };
}

async function answer(op: string, a: any): Promise<unknown> {
  switch (op) {
    case "lstart": return atc.parseLstart(a);
    case "claims": return atc.recordClaimsProcess(a[0] ?? undefined, a[1] ?? undefined);
    case "cpu": return atc.parseCpuTime(a);
    case "table": return atc.parseProcessTable(a);
    case "encode": return [atc.encodeAsPsWould(a), atc.psNeedle(a), atc.normalizeCommandLine(a), atc.decodeShellQuoting(a)];
    case "toolRoots": return atc.toolRoots(a);
    case "tree": {
      const tree = atc.descendantPids(a.rows, a.pid);
      const guard = atc.guardSet(a.rows, a.roles);
      return { tree: [...tree], cli: atc.containsAgentCli(a.rows, tree), guard: [...guard], groups: atc.allowedGroups(a.rows, tree, guard) };
    }
    case "lsofStdout": return parseLsofStdout(a);
    case "frozenNote": return frozenNoteLine(a);
    case "peers": {
      const rows = parseEstablishedPeers(a.text);
      return { rows, outside: outsidePeersOf(rows, new Set(a.tree)) };
    }
    case "launchctl": return parseLaunchctlServices(a);
    case "app": return [installRootOf(a), looksLikeAppExecutable(a)];
    case "xpc": {
      let printed = 0, now = 0;
      const x = createXpcAttribution({ print: async () => { printed++; return a.listing; }, now: () => now });
      const out: unknown[] = [];
      for (const call of a.calls) { now = call.now; out.push(await x.servicePidsOf(1, call.app, (pid) => a.commands[pid])); }
      return { out, printed };
    }
    case "pinnedBun": return pinnedBunPath(a.cwd, a.base ?? undefined, a.root);
    case "capture": return captureWithDeadline(a.argv, a.ms, { CAPTURE_PROBE: "set" });
    case "watchdog": return bridgeWatchdogStep(a[0], a[1], a[2], a[3]);
    case "ptyChoose": return choosePtyBridgeCommand(a);
    case "mtime": return newestFileMtime(a);
    case "acks": {
      const acks = new BridgeCreateAcks();
      const waits: Promise<unknown>[] = [];
      const sizes: unknown[] = [];
      for (const step of a.steps) {
        if (step.do === "wait") waits.push(acks.wait(step.id, step.ms).then((pid) => ({ pid }), (e) => ({ error: e.message })));
        else if (step.do === "settle") acks.settle(step.id, step.pid);
        else if (step.do === "fail") acks.fail(step.id, new Error(step.error));
        else if (step.do === "failAll") acks.failAll(new Error(step.error));
        else if (step.do === "cancel") acks.cancel(step.id);
        sizes.push([acks.size, acks.has(step.id ?? "")]);
      }
      const out = await Promise.all(waits.map((w) => Promise.race([w, Bun.sleep(400).then(() => "pending")])));
      return { out, sizes };
    }
    case "commandWork": {
      const work = commandWorkOver(() => a.rows, listenOf(a.listen));
      const sessions = work.sessions();
      return { sessions, tasks: sessions.map((s) => work.tasks(s)) };
    }
    case "label": return commandLabel(a[0], a[1]);
    case "spawned": return isTopicsSpawned(a ?? undefined);
    case "background": {
      const frames: unknown[] = [];
      pushBackgroundChanged({ broadcastToAll: (f: unknown) => frames.push(f) } as any, a);
      return frames;
    }
    case "closeClaim": return closeClaimConflicts(a);
    case "redirect": return stdoutTargetOf(a.command, a);
    case "nextDelay": return services.nextWatchDelay(a[0], a[1], a[2]);
    case "openFirst": return services.openFirst(a.listen, new Set(a.pages));
    case "commandShort": return services.commandShort(a);
    case "servicesOver": return {
      over: services.servicesOver(a.running, a.recent, listenOf(a.listen), a.now),
      processes: services.commandProcessesOf([...a.running, ...a.recent], a.topicId, listenOf(a.listen)),
    };
    case "serviceWatch": {
      const listeners = [...a.listeners];
      const changed: string[] = [];
      let rows: any[] = [];
      const watch = services.serviceWatch({
        rows: () => rows,
        listenersOf: async () => {
          const next = listeners.shift();
          if (!next) throw new Error("probe failed");
          return numbered(next) as any;
        },
        alive: (pid) => !a.dead.includes(pid),
        onChange: (row) => changed.push(row.processId),
        servesHtml: async (address) => a.html.includes(address.port),
      });
      const out: unknown[] = [];
      for (const pass of a.passes) {
        rows = pass;
        const c = await watch.tick();
        out.push({ changed: c, listen: rows.map((r) => watch.listenOf(r.processId) ?? null) });
      }
      return { out, changed };
    }
    case "runs": return sqliteRuns(a);
    case "liveWork": return liveWorkRows(a.input, a.now, a.ttl);
    case "weight": return weightOf(a.usage, a.context);
    case "parsePs": return parsePs(a);
    case "loadTop": {
      const groups = topGroups(parsePs(a.ps), a.server, a.sessions.map(([sessionKey, pid]: [string, number]) => ({ sessionKey, pid })));
      return { groups, line: loadTopLine(new Date(a.now), a.load, groups) };
    }
    case "offload": return decideOffload(a.input, a.config, { loadPerCore: a.load, readScript: (p) => a.scripts[p] });
    case "offloadConfig": return parseOffloadGuardConfig(a);
    case "leftovers": {
      const killed: number[] = [];
      // `own` stands for this process and its parent, which Bun reads itself.
      const found = await sweepRunLeftovers(a.worktree, { spare: [...a.spare, ...a.own] }, {
        table: async () => numbered(a.table) as any, cwds: async () => numbered(a.cwds) as any,
        kill: async (p) => { killed.push(p); }, describe: async (p) => (p % 2 === 0 ? "yes" : "node"),
      });
      return { found, killed, line: describeLeftovers(found) };
    }
    case "remoteDecision": return decideRemoteSpawn(a);
    case "localPlace": return localPlaceOf(a);
    case "remoteRun": {
      const node = pickNodeForChild(a.nodes);
      const started = node ? await startRemoteChildRun({
        node, body: null as any, baseUrlOf: () => a.baseUrl ?? null, tokenOf: () => a.token ?? null,
        createRun: async (i) => ({ runId: `run@${i.baseUrl}:${i.token}` }),
      }) : null;
      return { node, started };
    }
    case "dbTime": return parseDbTime(a);
    case "losses": {
      const db = new Database(a.db);
      try { return countLosses(db, a.now, { staleMin: a.staleMin, localMachineId: a.local, breakersFile: a.breakers ?? undefined }); }
      catch (e) { return { error: (e as Error).message }; }
      finally { db.close(); }
    }
    case "uncommitted": {
      try {
        const snapshot = snapshotUncommitted(a.dir);
        const kept = a.snapshot ? new Map(Object.entries(a.snapshot as Record<string, string>)) : snapshot;
        return { snapshot: Object.fromEntries(snapshot), lost: lostUncommitted(kept, a.dir) };
      } catch (e) { return { error: (e as Error).message }; }
    }
    case "terminals": return liveTerminals(a);
    case "terminalParsers": {
      const procs = terms.parsePs(a.ps);
      return {
        panes: terms.parseTmuxPanes(a.tmux), tabs: terms.parseTerminalTabs(a.tabs), procs,
        cwds: Object.fromEntries(terms.parseLsofCwd(a.lsof)), openers: Object.fromEntries(terms.parseSessionOpeners(procs)),
        foreground: Object.fromEntries(terms.parseForeground(procs)),
      };
    }
    case "pickVictim": return pickVictim(a.candidates, a.inFlight ?? undefined);
    case "thawReason": return thawReason(a);
    case "oneLine": return oneLine(a[0], a[1]);
    case "freezer": return freezer(a);
    default: throw new Error(`no op ${op}`);
  }
}

export async function runBun(cases: Case[]): Promise<any[]> {
  const out: any[] = [];
  // A cut through a pair leaves half a character in a JavaScript string; it
  // reaches the database and the log as U+FFFD, which is all Rust can hold.
  const wellFormed = (_: string, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v);
  for (const c of cases) out.push(JSON.parse(JSON.stringify((await answer(c.op, c.args)) ?? null), wellFormed));
  return out;
}
