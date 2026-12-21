/**
 * One native turn, in a process of its own.
 *
 * Spawned by the AI broker (`server/ai-bridge.mjs`) on behalf of the native
 * provider (`detached-turn.ts`), so a server restart does not touch it: the
 * broker keeps the process and every line it writes, and the next server
 * reads them back and follows the rest live.
 *
 * POOL MODE (`--pool`, added by the broker). One process serves several turns
 * at once, to keep the footprint of many live agents small. The broker
 * multiplexes the pipes: every stdin and stdout line is `<id>\t<payload>`, one
 * `id` per turn. A payload the host has no turn for is that turn's spec; a
 * payload that starts with \x01 is a frame of the pipe itself (`\x01kill`
 * in, `\x01exit <code>` out). The turn's own state (the MCP fleet proxy, its
 * commands, its journal) is scoped to it, never to the process.
 *
 * PROTOCOL. stdin: the first line is the turn's spec (`TurnSpec`); later lines
 * are controls (`HostControl` in `turn-effects.ts`: abort, and the freeze and
 * thaw of a command's deadline). stdout: the journal
 * (`turn-journal.ts`), one event per line, ending with `end`. stderr: logs.
 *
 * WHAT STAYS IN THE SERVER. The conversation (sent here whole, returned whole
 * in `end`), the usage registry and the turn-end registry (fed from the
 * journal), and the machine's MCP servers: their calls go to
 * `/api/mcp/call` on the server, retried while it restarts, instead of
 * mounting the whole fleet once per turn.
 */

import { writeSync } from "node:fs";
import { runAgentTurn, type AgentMessage, type AgentTurnOptions } from "./agent-loop";
import { nativeCommandByPid } from "../../lib/native-command-registry";
import type { ProviderHold } from "../../lib/provider-hold";
import { journalHostEffects, type HostControl } from "./turn-effects";
import { clearProviderHold } from "../../lib/provider-hold";
import type { Calibration } from "./context-window";
import type { ToolSpec, ToolResult } from "./tools";
import type { TopicsToolContext } from "./topics-tools";
import { runWithRemoteMcpFleet } from "./mcp-fleet";
import { journalingHandler, JOURNAL_VERSION, type RoundUsage } from "./turn-journal";
import { bridgeAuthHeaders, loopbackInit } from "../../mcp/topics-http";
import { defaultLifecycleHooks } from "../../services/lifecycle-hooks";
import type { AutonomyLevel } from "../../../shared/types";
import type { StopCause } from "../stop-reason";
import type { SteerItem } from "../../lib/turn-steer";
import { createDelegationTracker, type DelegationState } from "../../lib/delegation-policy";

export interface TurnSpec {
  v: number;
  sessionKey: string;
  model: string;
  effort?: string | null;
  maxTokens?: number;
  system?: string;
  reminder?: string;
  history: AgentMessage[];
  calibration?: Calibration;
  /** The agent's compaction ceiling in tokens (`agent-engine.json`); absent = the window's own. */
  compactAtTokens?: number | null;
  /** The session's delegation counter; absent = this chat gets no nudge (`lib/delegation-policy.ts`). */
  delegation?: DelegationState;
  /** Every tool but the MCP fleet's, as the server composed them. */
  tools: ToolSpec[];
  /** The MCP fleet's tools at spawn; refreshed by every MCP call's answer. */
  mcpTools: ToolSpec[];
  /** A sub-agent's profile (`subagent-tool-policy.ts`), serialized. */
  policy?: { allowed: string[] | null; noDelegation: boolean } | null;
  autonomy?: AutonomyLevel;
  workspace: string;
  topics?: TopicsToolContext | null;
  /**
   * Every Topics tool name (`topicsToolNames`), next to `topics`. This host
   * reads the table itself; the Rust one has none and sends exactly these
   * names to `/api/topics-tools/call`.
   */
  topicsTools?: string[];
  /** Where `/api/mcp/call` lives and how to authenticate to it. */
  server: { baseUrl: string; topicsHome?: string };
  /** The server's provider hold at spawn (see `journalHostEffects`). */
  hold?: ProviderHold | null;
}

/** How long an MCP call waits for a server that is restarting, in total. */
const MCP_SERVER_DOWN_MAX_MS = Number(process.env.TOPICS_NATIVE_HOST_MCP_WAIT_MS) || 10 * 60_000;

function log(msg: string): void {
  try { process.stderr.write(`[turn-host ${process.pid}] ${msg}\n`); } catch { /* stderr gone */ }
}

/**
 * Writes are synchronous so `end` is on disk before `exit`: a buffered write
 * lost at exit is a turn whose ending nobody reads.
 */
function writeLine(line: string): void {
  try { writeSync(1, line); } catch (err) { log(`stdout write failed: ${(err as Error).message}`); }
}

/** The pipe's own frames in pool mode (a payload that starts with this byte). */
const FRAME = "\x01";
const POOL_KILL = `${FRAME}kill`;

/**
 * Errors that prove the request never reached a server: nothing listens yet
 * (a restart), so sending it again cannot run the tool twice.
 */
const NOT_SENT_CODES = new Set(["ConnectionRefused", "ECONNREFUSED", "FailedToOpenSocket", "ENOENT"]);

export function requestNeverLeft(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && NOT_SENT_CODES.has(code);
}

/**
 * One MCP call through the server, retried while the server is down.
 *
 * ONLY A REQUEST THAT NEVER LEFT IS RETRIED. A restart can land while the
 * server is running the tool: the connection resets, and a blind retry ran a
 * send or a post twice. A refused connection, or a 502/503 from a server not
 * yet ready, did not run anything; any other failure gets an "outcome
 * unknown" answer and the model decides. The turn's own Stop ends the wait.
 */
export async function callServerMcp(
  spec: Pick<TurnSpec, "server" | "sessionKey">,
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  maxWaitMs: number = MCP_SERVER_DOWN_MAX_MS,
): Promise<{ result: ToolResult; specs?: ToolSpec[] }> {
  const url = `${spec.server.baseUrl.replace(/\/$/, "")}/api/mcp/call`;
  const deadline = Date.now() + maxWaitMs;
  let wait = 250;
  for (;;) {
    if (signal?.aborted) return { result: { content: "MCP call not sent: the turn was stopped", isError: true } };
    let notReady: string;
    try {
      const res = await fetch(url, {
        ...loopbackInit(),
        method: "POST",
        headers: { "content-type": "application/json", ...bridgeAuthHeaders(spec.server) },
        body: JSON.stringify({ name, input, sessionKey: spec.sessionKey }),
        ...(signal ? { signal } : {}),
      });
      if (res.status === 502 || res.status === 503) {
        notReady = `server unavailable (${res.status})`;
      } else {
        const body = await res.json().catch(() => null) as { result?: ToolResult; specs?: ToolSpec[]; error?: string } | null;
        if (!res.ok || !body?.result) {
          return { result: { content: body?.error ?? `MCP call failed (${res.status})`, isError: true } };
        }
        return { result: body.result, specs: body.specs };
      }
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (signal?.aborted) return { result: { content: "MCP call interrupted: the turn was stopped; it may or may not have run", isError: true } };
      if (!requestNeverLeft(err)) {
        return { result: { content: `MCP call outcome unknown, not retried (the server may have run it): ${msg}`, isError: true } };
      }
      notReady = msg;
    }
    if (Date.now() > deadline) return { result: { content: `server unreachable for MCP call: ${notReady}`, isError: true } };
    await new Promise<void>((r) => {
      const t = setTimeout(done, wait);
      function done() { clearTimeout(t); signal?.removeEventListener("abort", done); r(); }
      signal?.addEventListener("abort", done, { once: true });
    });
    wait = Math.min(wait * 2, 2_000);
  }
}

export interface TurnHandle {
  /** One control line for this turn (abort, steer, freeze, thaw). */
  control(msg: Partial<HostControl> & { t?: string }): void;
  /** Runs the turn to its `end` line. Never rejects. */
  run(): Promise<void>;
}

/**
 * One turn, with its own abort signal, steer queue, journal and MCP proxy.
 * `write` gets each journal line whole, newline included. Everything the turn
 * touches that is not its own (the provider hold, the plan usage) is the
 * process's, as before.
 */
export function createTurn(spec: TurnSpec, write: (line: string) => void, opts: { pooled?: boolean } = {}): TurnHandle {
  const abort = new AbortController();
  /** Steered messages the server sent, waiting for the next round boundary. */
  const steerWaiting: SteerItem[] = [];
  const control: TurnHandle["control"] = (msg) => {
    const item = (msg as { item?: SteerItem }).item;
    if (msg.t === "steer" && typeof item?.id === "string" && typeof item.text === "string") {
      steerWaiting.push(item);
    } else if (msg.t === "abort" && !abort.signal.aborted) {
      const cause = (msg as { cause?: string }).cause;
      log(`abort (${cause ?? "no cause"})`);
      abort.abort((cause ?? "user") as StopCause);
    } else if (msg.t === "freeze" && typeof msg.pid === "number") {
      nativeCommandByPid(msg.pid)?.onFreeze();
    } else if (msg.t === "thaw" && typeof msg.pid === "number") {
      nativeCommandByPid(msg.pid)?.onThaw(Number((msg as { frozenMs?: number }).frozenMs) || 0);
    }
  };
  const run = async (): Promise<void> => {
    const handler = journalingHandler(write);
    // A pooled host keeps its provider hold between turns: the server's view at
    // this turn's spawn is the truth, so a hold it no longer has is dropped.
    if (opts.pooled && !(spec.hold && spec.hold.untilMs > Date.now())) clearProviderHold();
    handler.emit({ e: "start", v: JOURNAL_VERSION, pid: process.pid, at: Date.now(), model: spec.model });
    const stopEffects = journalHostEffects(handler.emit, spec.hold ?? null, opts.pooled ? spec.sessionKey : undefined);
    let mcpTools = spec.mcpTools ?? [];
    const fleet = {
      specs: () => mcpTools,
      call: async (name: string, input: Record<string, unknown>) => {
        const out = await callServerMcp(spec, name, input, abort.signal);
        if (out.specs) mcpTools = out.specs;
        return out.result;
      },
    };
    try {
      await runWithRemoteMcpFleet(fleet, () => runTurnBody(spec, handler, abort, steerWaiting, () => mcpTools));
    } finally {
      stopEffects();
    }
  };
  return { control, run };
}

async function runTurnBody(
  spec: TurnSpec,
  handler: ReturnType<typeof journalingHandler>,
  abort: AbortController,
  steerWaiting: SteerItem[],
  currentMcpTools: () => ToolSpec[],
): Promise<void> {
  const policy = spec.policy ? { allowed: spec.policy.allowed ? new Set(spec.policy.allowed) : null, noDelegation: spec.policy.noDelegation } : null;
  const { toolAllowedByPolicy } = await import("../../lib/subagent-tool-policy");
  const allowed = (name: string) => toolAllowedByPolicy(policy, name);

  const delegation = spec.delegation ? createDelegationTracker(undefined, spec.delegation) : undefined;
  const opts: AgentTurnOptions = {
    model: spec.model,
    effort: spec.effort ?? null,
    maxTokens: spec.maxTokens,
    system: spec.system,
    reminder: spec.reminder,
    history: spec.history,
    calibration: spec.calibration,
    compactAtTokens: spec.compactAtTokens,
    ...(delegation ? { delegation } : {}),
    tools: () => {
      const all = [...spec.tools, ...currentMcpTools()];
      return policy ? all.filter((t) => allowed(t.name)) : all;
    },
    ...(policy ? { allowTool: allowed } : {}),
    toolContext: { workspace: spec.workspace, signal: abort.signal, sessionKey: spec.sessionKey },
    topics: spec.topics ?? undefined,
    autonomy: spec.autonomy,
    hooks: defaultLifecycleHooks(),
    sessionId: spec.sessionKey,
    signal: abort.signal,
    // Taken here, acknowledged on the journal in the same breath: the server
    // hands back at the turn's end only what this line does not name.
    takeSteer: () => {
      const taken = steerWaiting.splice(0);
      if (taken.length > 0) handler.emit({ e: "steered", items: taken });
      return taken.map((m) => m.text);
    },
    onRequestStart: () => handler.emit({ e: "req", at: Date.now() }),
    onRoundUsage: (u: RoundUsage) => {
      // A round's usage means the API answered: the server lifts an outage hold on it.
      handler.emit({ e: "api_ok", at: Date.now() });
      handler.emit({ e: "usage", u });
    },
  };

  try {
    await runAgentTurn(opts, handler);
  } catch (err) {
    // `runAgentTurn` reports its own failures through the handler; an
    // exception here is a bug in the host, and the turn must still end.
    const msg = err instanceof Error ? err.message : String(err);
    log(`turn threw: ${msg}`);
    if (abort.signal.aborted) handler.emit({ e: "aborted", m: { result: "", turnEnd: { end: "cancelled", cause: String(abort.signal.reason ?? "") } } });
    else handler.emit({ e: "error", msg });
  }
  let lastTools: ToolSpec[] = [];
  try { lastTools = opts.tools?.() ?? []; } catch { /* the keep-alive just does not start */ }
  handler.emit({
    e: "end",
    history: opts.history,
    calibration: opts.calibration,
    ...(delegation ? { delegation: delegation.state() } : {}),
    warm: { model: opts.model, effort: opts.effort, maxTokens: opts.maxTokens, system: opts.system, tools: lastTools },
    ...(steerWaiting.length > 0 ? { steerLeft: steerWaiting.splice(0) } : {}),
    ...(abort.signal.aborted && String(abort.signal.reason ?? "") === "user" ? { stoppedByPerson: true } : {}),
  });
}

/** Splits `<id>\t<payload>`; null for a line that is not tagged. */
export function splitTagged(line: string): { id: string; payload: string } | null {
  const tab = line.indexOf("\t");
  if (tab <= 0) return null;
  return { id: line.slice(0, tab), payload: line.slice(tab + 1) };
}

/** Reads stdin line by line; `onLine` gets each non-empty line without its newline. */
function readLines(onLine: (line: string) => void, onEnd: () => void): void {
  let pending = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    pending += chunk;
    let nl: number;
    while ((nl = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  });
  process.stdin.on("end", onEnd);
}

/** One turn, in a process of its own (the broker started it without `--pool`). */
export async function main(): Promise<void> {
  let turn: TurnHandle | null = null;
  /** Controls that arrive in the same chunk as the spec, before the turn exists. */
  const early: Array<Partial<HostControl> & { t?: string }> = [];
  const spec = await new Promise<TurnSpec>((resolve, reject) => {
    let got = false;
    readLines((line) => {
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { log("unparseable stdin line"); return; }
      if (!got) { got = true; resolve(msg as TurnSpec); return; }
      if (turn) turn.control(msg as Partial<HostControl>); else early.push(msg as Partial<HostControl>);
    }, () => { if (!got) reject(new Error("stdin closed before the spec")); });
  });
  turn = createTurn(spec, writeLine);
  for (const m of early.splice(0)) turn.control(m);
  await turn.run();
}

/**
 * Many turns in one process. The broker tags every line with the turn's id;
 * a turn's `end` is followed by an exit frame, and the process itself stays
 * until its stdin closes (the broker retires it once it serves no one).
 */
export async function mainPool(): Promise<void> {
  const turns = new Map<string, TurnHandle>();
  /** Ids the broker killed: whatever the turn still writes is dropped. */
  const killed = new Set<string>();
  const running = new Set<Promise<void>>();
  const tagged = (id: string, payload: string) => writeLine(`${id}\t${payload}`);
  const startTurn = (id: string, spec: TurnSpec): void => {
    const turn = createTurn(spec, (line) => { if (!killed.has(id)) tagged(id, line); }, { pooled: true });
    turns.set(id, turn);
    const p = turn.run()
      .catch((err: unknown) => {
        log(`turn ${id} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        if (!killed.has(id)) tagged(id, JSON.stringify({ e: "error", msg: `turn host failed: ${err instanceof Error ? err.message : String(err)}` }) + "\n");
      })
      .finally(() => {
        turns.delete(id);
        running.delete(p);
        if (!killed.has(id)) tagged(id, `${FRAME}exit 0\n`);
        killed.delete(id);
      });
    running.add(p);
  };
  await new Promise<void>((resolve) => {
    readLines((line) => {
      const t = splitTagged(line);
      if (!t) { log("untagged stdin line in pool mode"); return; }
      const turn = turns.get(t.id);
      if (t.payload === POOL_KILL) {
        if (turn) { killed.add(t.id); turn.control({ t: "abort", cause: "killed" }); }
        return;
      }
      let msg: unknown;
      try { msg = JSON.parse(t.payload); } catch { log(`unparseable stdin line for ${t.id}`); return; }
      if (turn) { turn.control(msg as Partial<HostControl>); return; }
      if (killed.has(t.id)) return;
      startTurn(t.id, msg as TurnSpec);
    }, resolve);
  });
  // The broker closed stdin: whatever still runs has no one to answer to.
  for (const turn of turns.values()) turn.control({ t: "abort", cause: "host-closed" });
  await Promise.race([Promise.allSettled([...running]), new Promise((r) => setTimeout(r, 3_000))]);
}

if (import.meta.main) {
  // stdout IS the journal. The loop's own logs (`[native] round:`, which
  // `scripts/token-audit.ts` reads from the server log) go to stderr, which
  // the server forwards to its stdout log (`forwardHostLog`).
  const toStderr = (...args: unknown[]) => { try { console.error(...args); } catch { /* stderr gone */ } };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  const pool = process.argv.includes("--pool");
  // Pool mode only: a turn's own `console.error` lines carry its tag too.
  if (pool) { console.error = toStderr; console.warn = toStderr; }
  (pool ? mainPool() : main()).then(() => process.exit(0), (err) => {
    log(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    if (!pool) writeLine(JSON.stringify({ e: "error", msg: `turn host failed: ${err instanceof Error ? err.message : String(err)}` }) + "\n");
    process.exit(1);
  });
}
