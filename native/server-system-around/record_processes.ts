/**
 * Preload of a Bun test run: records what each test hands to the modules of area
 * `processes` (and what their dependencies answered), asks Rust the same, and
 * writes the differences to `$PARITY_REPORT`.
 *
 *   PARITY_REPORT=/tmp/r.json bun test --preload ./native/server-system-around/record_processes.ts <bun test>
 */
import { afterAll, mock, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dir;
const server = join(here, "../../server");
const BIN = join(here, "target/debug/parity_processes");
const scratch = mkdtempSync(join(tmpdir(), "record-processes-"));

type Case = { op: string; args: any; bun: any; pick?: (rust: any) => any };
const deferred: Case[] = [];
const finals: (() => void)[] = [];
const recorded: Record<string, number> = {};
const skipped: Record<string, number> = {};
const mismatches: any[] = [];

const wellFormed = (_: string, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v);
const plain = (v: unknown): any => JSON.parse(JSON.stringify(v ?? null), wellFormed);
const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };

function ask(cases: { op: string; args: any }[]): any[] {
  const run = Bun.spawnSync([BIN], { stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  if (run.exitCode !== 0) return cases.map(() => ({ driverFailed: run.stderr.toString().slice(0, 500) }));
  return JSON.parse(run.stdout.toString());
}
function judge(c: Case, rust: any) {
  recorded[c.op] = (recorded[c.op] ?? 0) + 1;
  const got = plain(c.pick ? c.pick(rust) : rust);
  if (!Bun.deepEquals(got, c.bun)) mismatches.push({ op: c.op, args: c.args, bun: c.bun, rust: got });
}
/** Later, in one batch: nothing outside the arguments is read. */
const later = (op: string, args: unknown, bun: unknown, pick?: Case["pick"]) => deferred.push({ op, args: plain(args), bun: plain(bun), pick });
/** Now: the answer depends on files that the test will remove. */
const now = (op: string, args: unknown, bun: unknown, pick?: Case["pick"]) => {
  const c = { op, args: plain(args), bun: plain(bun), pick };
  judge(c, ask([c])[0]);
};

afterAll(() => {
  for (const end of finals) end();
  if (deferred.length) ask(deferred).forEach((rust, i) => judge(deferred[i]!, rust));
  writeFileSync(process.env.PARITY_REPORT!, JSON.stringify({ recorded, skipped, mismatches: mismatches.slice(0, 40), total: mismatches.length }));
});

const load = async (path: string) => ({ ...(await import(join(server, path))) }) as any;
function replace(path: string, real: any, overrides: Record<string, unknown>) {
  mock.module(join(server, path), () => ({ ...real, ...overrides }));
}
/** A pure function: the case is its arguments, mapped, and what it answered. */
function pure(real: any, names: Record<string, (a: any[], out: any) => [string, unknown, unknown, Case["pick"]?] | null>) {
  return Object.fromEntries(Object.entries(names).map(([name, map]) => [name, (...args: any[]) => {
    const out = real[name](...args);
    const c = map(args, out);
    if (c) later(c[0], c[1], c[2], c[3]);
    return out;
  }]));
}
const obj = (m: Map<unknown, unknown>) => Object.fromEntries(m);

// ── agent tool children ───────────────────────────────────────────────────
const atc = await load("lib/agent-tool-children");
replace("lib/agent-tool-children", atc, pure(atc, {
  recordClaimsProcess: ([at, lstart], o) => ["claims", [at, lstart], o],
  parseLstart: ([t], o) => ["lstart", t, o],
  parseCpuTime: ([t], o) => ["cpu", t, o],
  parseProcessTable: ([t], o) => ["table", t, o],
  normalizeCommandLine: ([t], o) => ["encode", t, o, (r) => r[2]],
  decodeShellQuoting: ([t], o) => ["encode", t, o, (r) => r[3]],
  encodeAsPsWould: ([t], o) => ["encode", t, o, (r) => r[0]],
  psNeedle: ([t], o) => ["encode", t, o, (r) => r[1]],
  descendantPids: ([rows, pid], o) => ["descendants", { rows, pid }, [...o]],
  containsAgentCli: ([rows, tree], o) => ["agentCli", { rows, tree: [...tree] }, o],
  guardSet: ([rows, roles], o) => ["guard", { rows, roles }, [...o]],
  allowedGroups: ([rows, tree, guard], o) => ["groups", { rows, tree: [...tree], guard: [...guard] }, o],
  toolRoots: ([i], o) => ["toolRoots", i, o],
}));

// ── probes ────────────────────────────────────────────────────────────────
const bg = await load("lib/background-shell-output");
replace("lib/background-shell-output", bg, pure(bg, {
  parseLsofStdout: ([t], o) => ["lsofStdout", t, o],
  frozenNoteLine: ([ms], o) => ["frozenNote", ms, o],
}));
const capture = await load("lib/bounded-capture");
replace("lib/bounded-capture", capture, {
  captureWithDeadline: async (argv: string[], ms: number, env?: Record<string, string>) => {
    const out = await capture.captureWithDeadline(argv, ms, env);
    if (/\/(ps|lsof)$/.test(argv[0]!)) now("capture", { argv, ms, env: env ?? {} }, out && { exitCode: out.exitCode }, (r) => r && { exitCode: r.exitCode });
    else now("capture", { argv, ms, env: env ?? {} }, out);
    return out;
  },
});
const peers = await load("lib/tree-network-peers");
replace("lib/tree-network-peers", peers, pure(peers, {
  parseEstablishedPeers: ([text], o) => ["peers", { text, tree: [] }, o, (r) => r.rows],
  outsidePeersOf: ([rows, tree], o) => ["outside", { rows, tree: [...tree] }, o],
}));
const xpc = await load("lib/xpc-attribution");
replace("lib/xpc-attribution", xpc, {
  ...pure(xpc, {
    parseLaunchctlServices: ([t], o) => ["launchctl", t, o],
    installRootOf: ([t], o) => ["app", t, o, (r) => r[0]],
    looksLikeAppExecutable: ([t], o) => ["app", t, o, (r) => r[1]],
    attributableServicePids: ([i], o) => ["attributable", {
      services: i.services, installRoot: i.installRoot,
      commands: Object.fromEntries(i.services.flatMap((s: any) => { const c = i.commandOf(s.pid); return c === undefined ? [] : [[s.pid, c]]; })),
    }, o],
  }),
  createXpcAttribution: (deps: any) => {
    const calls: any[] = [], out: any[] = [], commands: Record<number, string> = {}, listings = new Set<string>();
    let printed = 0;
    const clock = deps.now ?? Date.now;
    const inner = xpc.createXpcAttribution({ now: clock, print: async (pid: number) => { const t = await deps.print(pid); printed++; listings.add(t); return t; } });
    let pids = new Set<number>(), reset = false;
    finals.push(() => {
      if (!calls.length) return;
      if (reset || listings.size > 1 || pids.size > 1) return skip("xpc attribution: listing, app pid or reset changes between calls");
      now("xpc", { listing: [...listings][0] ?? "", commands, calls }, { out, printed });
    });
    return {
      async servicePidsOf(pid: number, app: string, commandOf: (p: number) => string | undefined) {
        const at = clock();
        const seen = (p: number) => { const c = commandOf(p); if (c !== undefined) commands[p] = c; return c; };
        const result = await inner.servicePidsOf(pid, app, seen);
        pids.add(pid); calls.push({ now: at, app }); out.push([...result]);
        return result;
      },
      _reset() { reset = true; inner._reset(); },
    };
  },
});
const pinned = await load("lib/pinned-bun-path");
replace("lib/pinned-bun-path", pinned, {
  pinnedBunPath: (cwd: string, base: string | undefined, root?: string) => {
    const out = pinned.pinnedBunPath(cwd, base, root);
    now("pinnedBun", { cwd, base, root: root ?? join(homedir(), ".topics", "bun") }, out);
    return out;
  },
});

// ── bridge ────────────────────────────────────────────────────────────────
const watchdog = await load("lib/bridge-watchdog");
replace("lib/bridge-watchdog", watchdog, pure(watchdog, {
  bridgeWatchdogStep: ([n, pong, byte, armed, mute, escalate], o) => (mute === undefined && escalate === undefined ? ["watchdog", [n, pong, byte, armed], o] : null),
}));
const selection = await load("lib/pty-bridge-selection");
replace("lib/pty-bridge-selection", selection, {
  ...pure(selection, { choosePtyBridgeCommand: ([i], o) => ["ptyChoose", i, o] }),
  newestFileMtime: (paths: string[]) => { const out = selection.newestFileMtime(paths); now("mtime", paths, out); return out; },
});

// ── commands ──────────────────────────────────────────────────────────────
const claim = await load("lib/close-claim");
replace("lib/close-claim", claim, pure(claim, { closeClaimConflicts: ([t], o) => ["closeClaim", t, o] }));
const ghost = await load("lib/ghost-script");
replace("lib/ghost-script", ghost, pure(ghost, { isTopicsSpawned: ([s], o) => ["spawned", s ?? null, o] }));
const redirect = await load("lib/command-redirect");
replace("lib/command-redirect", redirect, pure(redirect, { stdoutTargetOf: ([command, o2], o) => ["redirect", { command, ...o2 }, o] }));

const services = await load("lib/command-services");
const background = await load("lib/command-background");
replace("lib/command-background", background, {
  ...pure(background, { commandLabel: ([c, d], o) => ["label", d === undefined ? [c] : [c, d], o] }),
  pushBackgroundChanged: (ctx: any, cmd: any) => {
    const frames: unknown[] = [];
    background.pushBackgroundChanged({ broadcastToAll: (f: unknown) => { frames.push(f); ctx.broadcastToAll(f); } }, cmd);
    later("background", cmd, frames);
  },
  commandWorkOver: (rows: () => Iterable<any>, listenOf: (id: string) => any = () => undefined) => {
    const work = background.commandWorkOver(rows, listenOf);
    const args = () => { const all = [...rows()]; return { rows: all, listen: Object.fromEntries(all.flatMap((r) => { const l = listenOf(r.processId); return l ? [[r.processId, l]] : []; })) }; };
    return {
      sessions: () => { const out = work.sessions(); later("commandWork", args(), out, (r) => r.sessions); return out; },
      tasks: (key: string) => { const out = work.tasks(key); later("commandWork", args(), out, (r) => r.tasks[r.sessions.indexOf(key)] ?? []); return out; },
    };
  },
});
const listenMap = (rows: any[], listenOf: (id: string) => any) => Object.fromEntries(rows.flatMap((r) => { const l = listenOf(r.processId); return l ? [[r.processId, l]] : []; }));
replace("lib/command-services", services, {
  ...pure(services, {
    nextWatchDelay: (a, o) => ["nextDelay", a, o],
    openFirst: ([listen, pages], o) => ["openFirst", { listen, pages: [...pages] }, o],
    commandShort: ([c], o) => ["commandShort", c, o],
  }),
  servicesOver: (running: Iterable<any>, recent: Iterable<any>, listenOf: any, at: number) => {
    const a = [...running], b = [...recent];
    const out = services.servicesOver(a, b, listenOf, at);
    later("servicesOver", { running: a, recent: b, listen: listenMap([...a, ...b], listenOf), now: at, topicId: "" }, out, (r) => r.over);
    return out;
  },
  commandProcessesOf: (rows: Iterable<any>, topicId: string, listenOf: any) => {
    const all = [...rows];
    const out = services.commandProcessesOf(all, topicId, listenOf);
    later("servicesOver", { running: all, recent: [], listen: listenMap(all, listenOf), now: 0, topicId }, out, (r) => r.processes);
    return out;
  },
  serviceWatch: (deps: any) => {
    const passes: any[] = [], expected: any[] = [];
    let current: any = null, outside = false;
    const watch = services.serviceWatch({
      rows: () => { const rows = [...deps.rows()]; if (current) current.rows = plain(rows); return rows; },
      listenersOf: async (pids: number[]) => {
        if (!current) { outside = true; return deps.listenersOf(pids); }
        const map = await deps.listenersOf(pids);
        current.listeners = obj(map);
        return map;
      },
      alive: (pid: number) => { const v = deps.alive(pid); if (current) current.alive[pid] = v; return v; },
      onChange: (row: any) => { current?.changed.push(row.processId); deps.onChange(row); },
      servesHtml: deps.servesHtml && (async (a: any) => { const v = await deps.servesHtml(a); if (current) current.html[a.port] = v; return v; }),
    });
    finals.push(() => {
      if (!passes.length) return;
      if (outside) return skip("service watch driven by its timer as well");
      now("watchTape", { passes }, expected);
    });
    return {
      ...watch,
      listenOf: watch.listenOf,
      forget: (id: string) => { if (passes.length) skip("service watch: forget"); watch.forget(id); },
      tick: async () => {
        const pass: any = { rows: plain([...deps.rows()]), listeners: null, alive: {}, html: {}, changed: [] };
        current = pass;
        const changed = await watch.tick();
        current = null;
        const { changed: told, ...rest } = pass;
        passes.push(rest);
        expected.push({ changed, rows: told, listen: pass.rows.map((r: any) => plain(watch.listenOf(r.processId) ?? null)) });
        return changed;
      },
    };
  },
});

const commandProcess = await load("lib/command-process");
const fileTail = await load("lib/file-tail");
const commandRuns = await load("lib/command-runs");
const noted: [string, number][] = [];
let databases = 0;
const copyOf = (db: any) => { const path = join(scratch, `db${databases++}`); writeFileSync(path, db.serialize()); return path; };
const rowsOf = (db: any) => db.query("SELECT * FROM command_runs ORDER BY id").all();
/** One call on a copy of the database as it was: same answer, same frames, same rows after. */
function onCopy(db: any, step: any, call: (frames: unknown[]) => unknown) {
  if (typeof db?.serialize !== "function") { skip("command_runs on a database that cannot be copied"); return call([]); }
  const path = copyOf(db);
  const frames: unknown[] = [];
  let out: unknown, threw = false;
  try { out = call(frames); }
  catch (error) { threw = true; throw error; }
  finally {
    if (!(threw && step.do !== "insert")) {
      const [rust] = ask([{ op: "runs", args: { db: path, steps: [plain(step)] } }]);
      const after = new Database(path);
      judge({ op: `runs:${step.do}`, args: plain(step), bun: plain({ out: step.do === "insert" ? !threw : out ?? null, frames, rows: rowsOf(db) }) },
        { out: rust.out?.[0] ?? null, frames: rust.frames, rows: rowsOf(after), failed: rust.driverFailed });
      after.close();
    }
  }
  return out;
}
const at = <T>(t: number, fn: () => T): T => { setSystemTime(new Date(t)); try { return fn(); } finally { setSystemTime(); } };
replace("lib/command-runs", commandRuns, {
  insertRun: (db: any, run: any) => { onCopy(db, { do: "insert", run }, () => commandRuns.insertRun(db, run)); },
  closeRun: (db: any, id: string, end: any) => onCopy(db, { do: "close", id, end }, () => commandRuns.closeRun(db, id, end)),
  runLastOutputAt: (db: any, id: string) => onCopy(db, { do: "lastOutput", id }, () => commandRuns.runLastOutputAt(db, id)),
  latestRuns: (db: any, sessionKey: string, messageId: string) => onCopy(db, { do: "latest", sessionKey, messageId }, () => commandRuns.latestRuns(db, sessionKey, messageId)),
  noteRunAlive: (db: any, id: string, when = Date.now()) => {
    if (typeof db?.serialize !== "function") return commandRuns.noteRunAlive(db, id, when);
    const path = copyOf(db);
    commandRuns.noteRunAlive(db, id, when);
    ask([{ op: "aliveRuns", args: { db: path, noted, id, now: when } }]);
    const after = new Database(path);
    judge({ op: "runs:alive", args: { id, when }, bun: plain(rowsOf(db)) }, rowsOf(after));
    after.close();
    noted.push([id, when]);
  },
  closeRegistryRun: (ctx: any, row: any) => {
    const when = Date.now();
    for (let i = noted.length - 1; i >= 0; i--) if (noted[i]![0] === row.processId) noted.splice(i, 1);
    onCopy(ctx.db, { do: "registry", row, now: when }, (frames) => at(when, () =>
      commandRuns.closeRegistryRun({ db: ctx.db, broadcastToAll: (f: unknown) => { frames.push(f); ctx.broadcastToAll(f); } }, row)));
  },
  closeLostRun: (ctx: any, run: any) => {
    const when = Date.now();
    const files = { exit: commandProcess.readExitCode(run.exitPath), ended: commandProcess.endedWhileAway(run.exitPath, run.logPath, run.startedAt), log: null as string | null };
    try { files.log = fileTail.readFileEnd(run.logPath, commandRuns.RUN_OUTPUT_MAX_BYTES)?.text ?? null; } catch { /* no log */ }
    onCopy(ctx.db, { do: "lost", run, files, now: when }, (frames) => at(when, () =>
      commandRuns.closeLostRun({ db: ctx.db, broadcastToAll: (f: unknown) => { frames.push(f); ctx.broadcastToAll(f); } }, run)));
  },
});

// ── live work, weights, load ──────────────────────────────────────────────
const liveWork = await load("lib/live-work");
replace("lib/live-work", liveWork, pure(liveWork, {
  liveWorkRows: ([input, when, ttl], o) => ["liveWork", { input, now: when, ttl: ttl ?? 60_000 }, o],
}));

const registry = await load("providers/native-usage-registry");
const sessionContext = await load("db/session-context");
const windows = await load("usage/context-window");
const transcripts = await load("services/transcript-usage");
const transcriptPath = await load("lib/claude-transcript-path");
const weight = await load("lib/child-weight");
replace("lib/child-weight", weight, {
  ...pure(weight, { weightOf: ([usage, context], o) => ["weight", { usage, context }, o] }),
  nativeChildWeight: (db: any, row: any) => {
    const out = weight.nativeChildWeight(db, row);
    const port: any = { usage: null, context: null };
    if (row.sessionKey) {
      port.usage = registry.readNativeUsage(row.sessionKey);
      const measured = sessionContext.getSessionContext(db, row.sessionKey);
      if (measured) port.context = windows.classifyContext(measured.usedTokens, windows.windowForMeasure(measured, row.model));
    }
    now("childWeightTape", { row, port }, out);
    return out;
  },
  cliChildWeight: (row: any) => {
    const out = weight.cliChildWeight(row);
    const path = row.claudeSessionId ? transcriptPath.findClaudeTranscript(row.cwd, row.claudeSessionId) : null;
    const usage = path ? transcripts.createTranscriptUsageReader().read(path) : null;
    const last = usage?.lastCall;
    const context = last ? windows.classifyContext(last.contextTokens, windows.contextWindowFor(last.model)) : null;
    now("childWeightTape", { cli: true, row, port: { path, usage, context } }, out);
    return out;
  },
  childEstimate: (db: any, runtime: string) => {
    const out = weight.childEstimate(db, runtime);
    if (typeof db?.serialize !== "function") { skip("childEstimate on a database that cannot be copied"); return out; }
    const path = copyOf(db);
    const [durations] = ask([{ op: "childEstimate", args: { db: path, runtime } }]);
    judge({ op: "childEstimate", args: { runtime }, bun: plain(out) }, estimateBasis((durations as number[]).map((agentMs) => ({ agentMs }))) ?? null);
    return out;
  },
});
const { estimateBasis } = await import(join(here, "../../shared/task-countdown"));

const loadTop = await load("lib/load-top");
replace("lib/load-top", loadTop, {
  ...pure(loadTop, {
    parsePs: ([t], o) => ["parsePs", t, o],
    loadTopLine: () => null,
  }),
  createLoadTopReporter: (deps: any) => {
    const calls: any[] = [], lines: string[] = [];
    let pending: any = null;
    const server = deps.serverPid ?? process.pid;
    const report = loadTop.createLoadTopReporter({
      ...deps,
      serverPid: server,
      log: (line: string) => { lines.push(line); deps.log(line); },
      now: () => { const t = (deps.now ?? Date.now)(); if (pending) pending.now = t; return t; },
      readPs: async () => { const call = pending; try { const text = await (deps.readPs ?? loadTop.readPsTable)(); if (call) call.ps = text; return text; } catch (e) { if (call) call.ps = null; throw e; } },
    });
    finals.push(() => {
      if (!calls.length) return;
      now("reporter", { server, threshold: deps.threshold, interval: deps.intervalMs, sessions: (deps.sessions?.() ?? []).map((s: any) => [s.sessionKey, s.pid]), calls }, lines);
    });
    return (load1: number) => {
      // The clock is read only above the threshold: the same reading for Rust.
      pending = { load: load1, now: (deps.now ?? Date.now)(), ps: "" };
      calls.push(pending);
      report(load1);
    };
  },
});

// ── offload guard ─────────────────────────────────────────────────────────
const shellText = await load("lib/shell-exec-text");
const offload = await load("lib/offload-guard");
replace("lib/offload-guard", offload, {
  ...pure(offload, { parseOffloadGuardConfig: ([raw], o) => ["offloadConfig", raw ?? null, o] }),
  decideOffload: (input: any, config: any, ctx: any) => {
    const scripts: Record<string, string> = {};
    const out = offload.decideOffload(input, config, { ...ctx, readScript: ctx.readScript && ((p: string, base: string) => { const body = ctx.readScript(p, base); if (body !== undefined) scripts[p] = body; return body; }) });
    const exec: Record<string, string> = {};
    for (const text of [input.command, ...Object.values(scripts).map((s) => s.split("\n").slice(0, 200).join("\n"))]) {
      try { exec[text] = shellText.shellExecText(text); } catch { /* read as it is */ }
    }
    later("offload", { input, config, load: ctx.loadPerCore, scripts, exec }, out);
    return out;
  },
});

// ── leftovers, sub-agents ─────────────────────────────────────────────────
const leftovers = await load("lib/run-leftovers");
const processTree = await load("lib/process-tree");
replace("lib/run-leftovers", leftovers, {
  describeLeftovers: (found: any[]) => leftovers.describeLeftovers(found),
  sweepRunLeftovers: async (worktree: string, opts: any = {}, deps?: any) => {
    deps ??= {
      table: leftovers.readProcessTable, cwds: leftovers.readProcessCwds, kill: (p: number) => processTree.killProcessTree(p),
      describe: async (p: number) => Bun.spawnSync(["ps", "-o", "comm=", "-p", String(p)]).stdout.toString().trim().split("/").pop() || "?",
    };
    const tape: any = { table: {}, cwds: {}, names: {} };
    const killed: number[] = [];
    const found = await leftovers.sweepRunLeftovers(worktree, opts, {
      table: async () => { const t = await deps.table(); tape.table = obj(t); return t; },
      cwds: async () => { const c = await deps.cwds(); tape.cwds = obj(c); return c; },
      kill: async (p: number) => { killed.push(p); return deps.kill(p); },
      describe: async (p: number) => (tape.names[p] = await deps.describe(p)),
    });
    now("sweepTape", { worktree, spare: (opts.spare ?? []).filter(Boolean), own: [process.pid, process.ppid], ...tape },
      { found: [...found].sort((a, b) => a.pid - b.pid), killed: [...killed].sort((a, b) => a - b) });
    return found;
  },
});
const decision = await load("lib/subagent-remote-decision");
replace("lib/subagent-remote-decision", decision, pure(decision, {
  decideRemoteSpawn: ([r], o) => ["remoteDecision", r, o],
  localPlaceOf: ([i], o) => ["localPlace", i, o],
}));
const remoteRun = await load("lib/subagent-remote-run");
replace("lib/subagent-remote-run", remoteRun, {
  ...pure(remoteRun, { pickNodeForChild: ([nodes], o) => ["remoteRun", { nodes }, o, (r) => r.node] }),
  startRemoteChildRun: async (input: any) => {
    let asked: any = null;
    const out = await remoteRun.startRemoteChildRun({ ...input, createRun: async (i: any) => { const r = await input.createRun(i); asked = { ...i, runId: r.runId }; return r; } });
    // The driver's node answers `run@<url>:<token>`: compared by what was sent.
    later("remoteRun", { nodes: [{ ...input.node, online: true, slots: input.node.load + 1 }], baseUrl: input.baseUrlOf(input.node.machineId), token: input.tokenOf(input.node.machineId) },
      out.ok ? { ok: true, runId: `run@${asked.baseUrl}:${asked.token}` } : out, (r) => r.started);
    return out;
  },
});

// ── lifecycle losses ──────────────────────────────────────────────────────
let rules: any = null;
const boot = await load("lib/ripresa-boot");
const notices = await load("lib/background-notice");
const wake = await load("services/wake-breaker");
const blob = await load("../shared/message-blob");
const blocksOf = (raw: unknown) => { try { return JSON.parse(blob.decodeCol(raw) ?? "null"); } catch { return null; } };
const messageRow = (r: any) => r && { sk: r.sk, id: r.id, ruolo: r.ruolo, ts: r.ts };
replace("lib/ripresa-boot", boot, {
  lastRecentMessages: (db: any, when: number) => {
    const out = boot.lastRecentMessages(db, when);
    if (rules) { rules.last = out.map(messageRow); for (const r of out) rules.blocks[r.id] = blocksOf(r.blocks); }
    return out;
  },
  previousConversationRow: (db: any, row: any) => {
    const out = boot.previousConversationRow(db, row);
    if (rules) { rules.previous[row.id] = messageRow(out); if (out) rules.blocks[out.id] = blocksOf(out.blocks); }
    return out;
  },
  resumeVerdict: (r: any, when: number) => { const out = boot.resumeVerdict(r, when); if (rules) rules.verdicts[r.sessionKey] = out; return out; },
});
replace("lib/background-notice", notices, {
  isBackgroundNoticeRow: (blocks: any) => { const out = notices.isBackgroundNoticeRow(blocks); if (rules && out) rules.notices.push(blocks); return out; },
});
replace("services/wake-breaker", wake, {
  beatClosesWindow: (failure: number, beat: number | null, when: number) => {
    const out = wake.beatClosesWindow(failure, beat, when);
    if (rules?.asking) rules.beats[`${failure}|${rules.asking}`] = out;
    return out;
  },
  nodeOwnBeat: (row: any, isCloud: any) => {
    if (rules) rules.asking = `${row.baseUrl ?? ""}|${row.lastHeartbeatAt ?? ""}`;
    return wake.nodeOwnBeat(row, isCloud);
  },
});
const losses = await load("lib/lifecycle-losses");
replace("lib/lifecycle-losses", losses, {
  ...pure(losses, { parseDbTime: ([v], o) => ["dbTime", v ?? null, o] }),
  countLosses: (db: any, when: number, opts: any) => {
    if (typeof db?.serialize !== "function") { skip("countLosses on a database that cannot be copied"); return losses.countLosses(db, when, opts); }
    const path = copyOf(db);
    rules = { last: [], blocks: {}, previous: {}, verdicts: {}, notices: [], beats: {} };
    try {
      const out = losses.countLosses(db, when, opts);
      now("lossesTape", { db: path, now: when, opts, rules }, out);
      return out;
    } finally { rules = null; }
  },
  snapshotUncommitted: (dir: string) => {
    const out = losses.snapshotUncommitted(dir);
    now("uncommitted", { dir }, obj(out), (r) => r.snapshot);
    return out;
  },
  lostUncommitted: (snapshot: Map<string, string>, dir: string) => {
    const out = losses.lostUncommitted(snapshot, dir);
    now("uncommitted", { dir, snapshot: obj(snapshot) }, [...out].sort(), (r) => [...(r.lost ?? [])].sort());
    return out;
  },
});

// ── live terminals ────────────────────────────────────────────────────────
const terms = await load("lib/live-terminals");
replace("lib/live-terminals", terms, {
  ...pure(terms, {
    parseTmuxPanes: ([t], o) => ["terminalParsers", { tmux: t, tabs: "", ps: "", lsof: "" }, o, (r) => r.panes],
    parseTerminalTabs: ([t], o) => ["terminalParsers", { tmux: "", tabs: t, ps: "", lsof: "" }, o, (r) => r.tabs],
    parsePs: ([t], o) => ["terminalParsers", { tmux: "", tabs: "", ps: t, lsof: "" }, o, (r) => r.procs],
    parseLsofCwd: ([t], o) => ["terminalParsers", { tmux: "", tabs: "", ps: "", lsof: t }, obj(o), (r) => r.cwds],
  }),
  createLiveTerminals: (deps: any) => {
    if (!deps.run) { skip("live terminals over the real machine"); return terms.createLiveTerminals(deps); }
    const answers: Record<string, any[]> = {}, calls: Record<string, unknown[]> = {}, steps: any[] = [], out: any[] = [];
    let running = 0, unsettled = 0, overlapped = false, current: any = null;
    const clock = deps.now ?? Date.now;
    const inner = terms.createLiveTerminals({
      ...deps,
      run: async (file: string, args: string[], o?: any) => {
        const name = file.split("/").pop()!;
        const list = (answers[name] ??= []);
        const slot = list.push("") - 1;
        (calls[name] ??= []).push(args.filter((x) => !x.includes("Terminal")));
        unsettled++;
        try { return (list[slot] = await deps.run(file, args, o)); }
        catch (e: any) { list[slot] = { error: { message: String(e?.message ?? e), stderr: e?.stderr ?? "", code: e?.code, killed: e?.killed, signal: e?.signal } }; throw e; }
        finally { unsettled--; }
      },
      topics: () => { try { const t = deps.topics(); if (current) current.topics = plain(t); return t; } catch (e) { if (current) current.topicsThrow = true; throw e; } },
      topicsScreen: async (id: string) => { const v = await deps.topicsScreen(id); if (current) current.screen = v; return v; },
      topicsSend: (id: string, data: string) => { const v = deps.topicsSend(id, data); if (current) current.sent = v; return v; },
    });
    async function step<T>(what: any, call: () => Promise<T>, shown: (v: T) => unknown): Promise<T> {
      if (running++) overlapped = true;
      // A read still unanswered when the next call comes is state Rust holds apart.
      if (unsettled) overlapped = true;
      const s = { ...what, now: clock() };
      current = s; steps.push(s);
      const slot = out.push(null) - 1;
      try { const v = await call(); out[slot] = plain(shown(v)); return v; }
      catch (e) { out[slot] = { refused: (e as Error).message }; throw e; }
      finally { running--; }
    }
    finals.push(() => {
      if (!steps.length) return;
      if (overlapped) return skip("live terminals: calls overlap, or a background read never answers in time");
      now("terminals", {
        socket: process.env.TOPICS_TMUX_SOCKET, ttl: deps.ttlMs, tmux: deps.sources?.tmux ?? true,
        terminal: deps.sources?.terminal ?? process.platform === "darwin", topics: [], answers, steps,
      }, unsettled ? { out } : { out, calls }, (r) => (unsettled ? { out: r.out } : { out: r.out, calls: r.calls }));
    });
    return {
      list: (opts?: any) => step({ do: "list", force: opts?.force }, () => inner.list(opts), (rows) => ({ rows, read: inner.terminalAppRead() })),
      screen: (id: string) => step({ do: "screen", id }, () => inner.screen(id), (v) => v),
      send: (id: string, text: string, opts?: any) => step({ do: "send", id, text, enter: opts?.enter }, () => inner.send(id, text, opts), (v) => v),
      terminalAppRead: () => inner.terminalAppRead(),
    };
  },
});

// ── swap freezer ──────────────────────────────────────────────────────────
const mem = await load("services/mem-signal");
const freeze = await load("services/swap-freeze");
replace("services/swap-freeze", freeze, {
  ...pure(freeze, {
    pickVictim: ([candidates, inFlight], o) => ["pickVictim", { candidates, inFlight: Number.isFinite(inFlight) ? inFlight : null }, o],
    thawReason: ([i], o) => ["thawReason", i, o],
    oneLine: ([c, max], o) => ["oneLine", [c, max ?? 120], o],
  }),
  createSwapFreezer: (deps: any) => {
    let tape: Record<string, unknown[]> = {}, trace: unknown[] = [];
    let stepNow: number | null = null;
    let threw = false, running = false, overlapped = false;
    const put = <T>(name: string, value: T): T => { (tape[name] ??= []).push(plain(value)); return value; };
    const sync = (name: string, fn: (...a: any[]) => any) => (...a: any[]) => { try { return put(name, fn(...a)); } catch (e) { put(name, null); if (name !== "inFlight") threw = true; throw e; } };
    const asynchronous = (name: string, fn: (...a: any[]) => Promise<any>, shape: (v: any) => any = (v) => v) => async (...a: any[]) => {
      try { const v = await fn(...a); put(name, shape(v)); return v; }
      catch (e) { put(name, null); if (name === "table" || name.startsWith("stat")) threw ||= name === "table"; throw e; }
    };
    const maybeMap = (m: Map<number, string> | null) => (m === null ? null : obj(m));
    const clock = deps.now ?? Date.now;
    const ledger = deps.ledger;
    const inner = freeze.createSwapFreezer({
      ...deps,
      now: () => stepNow ?? (stepNow = put("now", clock())),
      processTable: asynchronous("table", deps.processTable),
      footprintKB: (pid: number) => put(`footprint:${pid}`, deps.footprintKB(pid)),
      residentKB: (pid: number) => put(`resident:${pid}`, deps.residentKB(pid)),
      lstartOf: asynchronous("lstart", deps.lstartOf, maybeMap),
      statOf: asynchronous("stat", deps.statOf, maybeMap),
      signal: (pid: number, sig: string) => { trace.push(["signal", pid, sig]); deps.signal(pid, sig); },
      sessions: sync("sessions", deps.sessions),
      natives: sync("natives", deps.natives),
      guardRoles: sync("roles", deps.guardRoles),
      xpcServicePids: async (pid: number, ...a: any[]) => { try { return put(`xpc:${pid}`, await deps.xpcServicePids(pid, ...a)); } catch (e) { put(`xpc:${pid}`, null); throw e; } },
      outsidePeers: asynchronous("peers", deps.outsidePeers),
      ledger: {
        ...ledger,
        begin: (t: any) => { trace.push(["begin", plain(t)]); ledger.begin(t); },
        addBatch: (id: string, b: any) => { trace.push(["batch", id, plain(b)]); ledger.addBatch(id, b); },
        release: (id: string) => { trace.push(["release", id]); ledger.release(id); },
        freezeCount: (r: any) => put(`freezeCount:${r.pid}`, ledger.freezeCount(r)),
        bumpCount: (r: any, when: number) => put("bumpCount", ledger.bumpCount(r, when)),
        pruneCounts: (alive: any) => ledger.pruneCounts(alive),
      },
      log: (line: string) => { trace.push(["log", line]); deps.log(line); },
      ourWorkInFlight: deps.ourWorkInFlight && sync("inFlight", deps.ourWorkInFlight),
      note: (task: string, text: string) => { if (deps.note) { trace.push(["note", task, text]); deps.note(task, text); } },
      announce: (event: any) => { trace.push(["announce", plain(event)]); deps.announce?.(event); },
      onFreezeTree: (root: any) => { trace.push(["onFreeze", root.pid]); deps.onFreezeTree?.(root); },
      onThawTree: (root: any, ms: number) => { trace.push(["onThaw", root.pid, ms]); deps.onThawTree?.(root, ms); },
    });
    const steps: any[] = [], expected: any[] = [];
    const snapshot = (result: unknown) => {
      const last = inner.lastActionAt();
      return plain({ result, trace, views: inner.views(), count: inner.frozenCount(), gb: inner.frozenGB(), last: Number.isFinite(last) ? last : null });
    };
    const record = (name: string, args: unknown, result: unknown) => {
      steps.push({ do: name, args: plain(args), tape });
      expected.push(snapshot(result));
      tape = {}; trace = []; stepNow = null;
    };
    const beat = async (name: string, args: any, call: () => Promise<unknown>, result = false) => {
      if (running) overlapped = true;
      running = true;
      const out = await call();
      running = false;
      record(name, args, result ? out : null);
      return out;
    };
    finals.push(() => {
      if (!steps.length) return;
      if (threw) return skip("swap freezer: a dependency throws, which a Rust port cannot");
      if (overlapped) return skip("swap freezer: overlapping beats (the Rust tick takes &mut self)");
      now("freezerTape", { hasNote: !!deps.note, steps }, expected);
    });
    return {
      ...inner,
      tick: (i: any) => {
        put("signs", mem.swapSigns(i.swap)); put("reason", mem.swapReasonIt(i.swap));
        return beat("tick", i, () => inner.tick(i));
      },
      release: (key: string) => beat("release", key, () => inner.release(key)),
      thawAll: (reason?: string) => beat("thawAll", reason ?? null, () => inner.thawAll(reason)),
      freezableCommands: () => beat("freezableCommands", null, () => inner.freezableCommands(), true),
      isHold: (key: string) => { const out = inner.isHold(key); record("isHold", key, out); return out; },
      frozenMsSince: (key: string, t: number) => { const out = inner.frozenMsSince(key, t); record("frozenMsSince", [key, t], out); return out; },
    };
  },
});
