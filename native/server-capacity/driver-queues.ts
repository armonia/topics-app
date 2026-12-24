/**
 * The Bun side of `parity-queues.test.ts`: the code of the server with the same
 * scripted neighbours `src/queues/testing.rs` gives to the Rust one. Each
 * function takes the question the Rust driver gets. Not a server.
 */
import { classifyTurnError, type TurnEndInfo } from "../../server/providers/stop-reason";
import type { ProviderDoneMessage } from "../../server/providers/types";
import { avvisoPerTurno } from "../../server/lib/cancelled-notice";
import { createLateAnswerLane } from "../../server/lib/late-answer-lane";
import { makeSerialQueue } from "../../server/lib/serial-queue";
import { acquireHeavySlotForCommand } from "../../server/services/heavy-slot-default";
import { createHeavySlotBroker, type HeavyPressure, type HeavySlotConfig } from "../../server/services/heavy-slot";
import { createIntegrationQueue, type IntegrationMeasure, type IntegrationQueue } from "../../server/services/integration-queue";
import type { ContentBlock, StoredMessage } from "../../server/types";
import { startDriver } from "./driver-capacity";

export const startQueuesDriver = () => startDriver("parity-queues");

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The broker of heavy commands.

export type BrokerStep = {
  do: "machine" | "request" | "renew" | "release" | "status";
  ms?: number; mem?: number | null; cpu?: number | null; dead?: number[];
  label?: string; pid?: number | null; id?: string;
  /** The id of the n-th answer. */
  of?: number;
};

export function brokerInBun(q: { now: number; config: Partial<HeavySlotConfig>; steps: BrokerStep[] }) {
  let { now } = q;
  let pressure: HeavyPressure = { availableMemGB: null, cpuPct: null };
  let dead: number[] = [];
  const broker = createHeavySlotBroker({ now: () => now, pressure: () => pressure, alive: (pid) => !dead.includes(pid) }, q.config);
  const ids: string[] = [];
  return q.steps.map((step) => {
    const id = (step.of === undefined ? undefined : ids[step.of]) ?? step.id;
    switch (step.do) {
      case "machine":
        now += step.ms ?? 0;
        pressure = { availableMemGB: step.mem ?? null, cpuPct: step.cpu ?? null };
        dead = step.dead ?? [];
        return null;
      case "request": {
        const answer = broker.request({ label: step.label ?? "", pid: step.pid, id });
        ids.push(answer.id);
        return answer;
      }
      case "renew": return broker.renew(id ?? "none");
      case "release": return broker.release(id ?? "none");
      // A copy: the broker hands over its live rows.
      case "status": return structuredClone(broker.status());
    }
  });
}

// One job at a time per key.

export type SerialJob = { key: string; name: string; turns: number; fails: boolean; nested: Array<{ key: string; name: string }> };

export async function serialInBun(q: { rounds: SerialJob[][] }) {
  const queue = makeSerialQueue();
  const log: string[][] = [];
  const rounds: unknown[] = [];
  for (const round of q.rounds) {
    const jobs = round.map((spec) => queue.enqueue(spec.key, async () => {
      log.push(["start", spec.key, spec.name]);
      for (let i = 0; i < spec.turns; i++) await Promise.resolve();
      for (const child of spec.nested) void queue.enqueue(child.key, async () => { log.push(["start", child.key, child.name]); });
      log.push(["end", spec.key, spec.name]);
      if (spec.fails) throw new Error(`fail-${spec.name}`);
      return `ok-${spec.name}`;
    }));
    const asked = queue.size();
    const results = (await Promise.allSettled(jobs)).map((r) => (r.status === "fulfilled" ? r.value : { error: message(r.reason) }));
    await settle();
    rounds.push({ asked, results, left: queue.size() });
  }
  return { rounds, log };
}

// The integration queue.

type Script = Partial<Omit<IntegrationMeasure, "measured">> & { measured?: string[]; throws?: string };
export interface World {
  landed?: boolean; maxBatch?: number;
  solo?: string[]; soloFails?: string[];
  merged?: string[]; mergedFails?: string[]; direct?: string[]; directFails?: string[];
  /** The card stops being wanted after this many questions; `wantedFailsAt` is the question that throws. */
  wantedFor?: Record<string, number>; wantedFailsAt?: Record<string, number>;
  conflicting?: string[]; bad?: string[]; badTogether?: string[];
  /** By measure: what replaces the answer, and the cards asked for meanwhile. */
  measures?: Record<string, Script>; during?: Record<string, string[]>;
  onLand?: Record<string, string[]>;
  landFails?: string[]; bounceFails?: string[];
  givesUp?: boolean; giveUpFails?: string[]; abandons?: boolean; abandonFails?: string[];
  bisect?: { throws?: string; answer?: { guilty: string[]; why?: Record<string, string> } | null };
}

export async function integrationInBun(q: { world: World; rounds: string[][] }) {
  const { world } = q;
  const events: unknown[] = [];
  const onMain: string[] = [];
  const asked = new Map<string, number>();
  let measures = 0;
  const fails = (what: keyof World, id: string) => {
    if ((world[what] as string[] | undefined)?.includes(id)) throw new Error(`${what} ${id}`);
  };
  const request = (ids: string[] | undefined) => { for (const id of ids ?? []) queue.request("p", id); };
  const queue: IntegrationQueue = createIntegrationQueue({
    landed: world.landed,
    maxBatch: world.maxBatch,
    collectMs: 0,
    measure: async (_project, ids) => {
      const n = measures++;
      request(world.during?.[n]);
      events.push(["measure", [...ids], queue.pending("p")]);
      await Promise.resolve();
      const script = world.measures?.[n];
      if (script?.throws) throw new Error(script.throws);
      const measured = ids.filter((id) => !world.conflicting?.includes(id));
      const conflicts = ids.filter((id) => world.conflicting?.includes(id)).map((taskId) => ({ taskId, why: "conflitto su a.ts" }));
      const red = measured.some((id) => world.bad?.includes(id))
        || (!!world.badTogether?.length && world.badTogether.every((id) => measured.includes(id) || onMain.includes(id)));
      return {
        measured, conflicts, verdict: !measured.length ? "empty" : red ? "fail" : "pass",
        ...(measured.length ? { commit: "c0ffee1234" } : {}), ...(red ? { why: "unit-ci rosso" } : {}), ...script,
      };
    },
    land: async (_project, id) => {
      events.push(["land", id]);
      request(world.onLand?.[id]);
      await Promise.resolve();
      fails("landFails", id);
      onMain.push(id);
    },
    bounce: async (_project, id, why) => { events.push(["bounce", id, why]); fails("bounceFails", id); },
    stillWanted: (_project, id) => {
      const n = asked.get(id) ?? 0;
      asked.set(id, n + 1);
      if (world.wantedFailsAt?.[id] === n) throw new Error(`wanted ${id}`);
      return n < (world.wantedFor?.[id] ?? Infinity);
    },
    solo: (_project, id) => { fails("soloFails", id); return !!world.solo?.includes(id); },
    giveUp: world.givesUp === undefined ? undefined : (_project, id, why) => { events.push(["giveUp", id, why]); fails("giveUpFails", id); },
    abandon: world.abandons ? (_project, id, why) => { events.push(["abandon", id, why]); fails("abandonFails", id); } : undefined,
    dropped: (_project, id) => { events.push(["dropped", id]); },
    note: (id, text) => { events.push(["note", id, text]); },
    onGreen: (id) => { events.push(["green", id]); },
    log: (line) => { events.push(["log", line]); },
    viaMergeQueue: async (_project, id) => { fails("directFails", id); return !!world.direct?.includes(id); },
    alreadyMerged: async (_project, id) => { fails("mergedFails", id); return !!world.merged?.includes(id); },
    bisect: world.bisect ? async (_project, ids, why) => {
      events.push(["bisect", [...ids], why]);
      if (world.bisect!.throws) throw new Error(world.bisect!.throws);
      return world.bisect!.answer ?? null;
    } : undefined,
  });
  for (const ids of q.rounds) {
    request(ids);
    // An error nobody catches ends the round: Bun gives it to whoever waits.
    await queue.idle("p").catch((error) => events.push(["crashed", message(error)]));
    events.push(["idle", queue.pending("p")]);
  }
  return events;
}

// The late answer of a closed turn.

export type LateStep = { on: "text" | "thinking" | "done" | "aborted" | "error" | "heard" | "dropped"; text?: string; message?: { result?: string; turnEnd?: TurnEndInfo } };
export interface LateQuestion {
  row: { content?: string; thinking?: string; blocks?: ContentBlock[] } | null | "throw";
  live: { content: string; thinking: string; blocks: ContentBlock[] };
  closed: boolean; direct: boolean; topicId?: string; saveEvery: number; saveFailsAt?: number; now: number;
  steps: LateStep[];
}

/** The sentences the other slices write for the ends of these steps. */
export function endWords(steps: LateStep[]) {
  const classified: Record<string, TurnEndInfo> = {};
  const notices: Record<string, string | null> = {};
  for (const step of steps) {
    const info = step.on === "error" ? (classified[step.text!] = classifyTurnError(step.text, "provider-error")) : step.message?.turnEnd;
    if (!info) continue;
    for (const resumes of [true, false]) {
      notices[JSON.stringify([info.end, info.cause ?? null, info.detail ?? null, resumes])] = avvisoPerTurno(info, { haProdotto: true, riprendeDaSolo: resumes });
    }
  }
  return { classified, notices };
}

export function lateInBun(q: LateQuestion) {
  const events: unknown[] = [];
  const state = structuredClone(q.live);
  const { blocks } = state;
  let saves = 0;
  const grow = (kind: "text" | "thinking") => (text: string) => {
    const last = blocks.at(-1);
    if (last?.kind === kind) last.text += text;
    else blocks.push({ kind, text } as ContentBlock);
  };
  const lane = createLateAnswerLane({
    sessionKey: "topic:t", topicId: q.topicId, rowId: () => "row", directAnswer: () => q.direct, isClosed: () => q.closed,
    readRow: () => {
      if (q.row === "throw") throw new Error("row unreadable");
      return structuredClone(q.row) as StoredMessage | null;
    },
    blocks,
    content: { get: () => state.content, set: (value) => { state.content = value; } },
    thinking: { get: () => state.thinking, set: (value) => { state.thinking = value; } },
    appendTextBlock: grow("text"), appendThinkingBlock: grow("thinking"),
    setBlocksBytes: (bytes) => { events.push(["bytes", bytes]); },
    save: (force) => {
      events.push(["save", force, state.content, structuredClone(blocks)]);
      if (++saves === q.saveFailsAt) throw new Error("disk full");
    },
    broadcast: (frame) => { events.push(["broadcast", frame]); },
    finalText: (end) => (typeof end?.result === "string" ? end.result : null),
    saveEvery: q.saveEvery, onOpen: () => { events.push(["open"]); }, onClose: () => { events.push(["close"]); },
  });
  const real = { warn: console.warn, now: globalThis.Date };
  console.warn = (line: string, error?: unknown) => { events.push(["warn", line, error === undefined ? null : message(error)]); };
  // Only `new Date()` is read here.
  globalThis.Date = class extends real.now { constructor() { super(q.now); } } as DateConstructor;
  try {
    for (const step of q.steps) {
      const end = step.message as ProviderDoneMessage | undefined;
      try {
        if (step.on === "text") lane.handlers.onTextDelta?.(step.text!, "");
        else if (step.on === "thinking") lane.handlers.onThinkingDelta?.(step.text!);
        else if (step.on === "done") lane.handlers.onDone?.(end);
        else if (step.on === "aborted") lane.handlers.onAborted?.(end);
        else if (step.on === "error") lane.handlers.onError?.(step.text!);
        else if (step.on === "heard") lane.onHeard(step.text!);
        else lane.onDropped(step.text!);
      } catch (error) { events.push(["threw", message(error)]); }
      events.push(["then", lane.isOpen()]);
    }
  } finally { console.warn = real.warn; globalThis.Date = real.now; }
  return { content: state.content, thinking: state.thinking, blocks, events };
}

// A command of a session in the server's line.

export interface PlaceQuestion { raw?: string; base: string | null; grants: boolean; stop: "never" | "before" | "base" | "wait"; label: string }

export async function commandPlaceInBun(q: PlaceQuestion) {
  const events: unknown[] = [];
  const stop = new AbortController();
  if (q.stop === "before") stop.abort();
  let open = () => {};
  const gate = q.stop === "wait" ? new Promise<void>((r) => { open = r; }) : Promise.resolve();
  const fetchFn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { label?: string; id?: string };
    if (url.endsWith("/release")) { events.push(["release", body.id]); return Response.json({ ok: true }); }
    events.push(["acquire", url.replace("/api/heavy-slot/acquire", ""), body.label]);
    await gate;
    return Response.json(q.grants ? { state: "granted", id: "w1", waitedMs: 0 } : {});
  }) as unknown as typeof fetch;
  if (q.raw === undefined) delete process.env.TOPICS_HEAVY_MAX_WAIT_MS;
  else process.env.TOPICS_HEAVY_MAX_WAIT_MS = q.raw;
  let returned = false;
  const asking = acquireHeavySlotForCommand({
    label: q.label, signal: stop.signal, fetchFn,
    base: async () => {
      if (q.stop === "base") stop.abort();
      events.push(["base"]);
      if (q.base === "throw") throw new Error("no port");
      return q.base;
    },
  }).then((lease) => { returned = true; return lease; });
  await settle();
  if (q.stop === "wait") {
    stop.abort();
    await settle();
    events.push(["returned", returned]);
    open();
  }
  const lease = await asking;
  events.push(["lease", lease !== null]);
  lease?.release();
  await settle();
  return events;
}

/** The longest wait Bun reads from `raw`, found from outside: is `ms` still under it? */
export async function waitsPast(raw: string | undefined, ms: number): Promise<boolean> {
  if (raw === undefined) delete process.env.TOPICS_HEAVY_MAX_WAIT_MS;
  else process.env.TOPICS_HEAVY_MAX_WAIT_MS = raw;
  const real = Date.now;
  let asked = 0;
  let now = 0;
  const fetchFn = (async (url: string) => {
    if (!url.endsWith("/acquire")) return Response.json({ ok: true });
    asked += 1;
    now = ms;
    return Response.json(asked === 1 ? { state: "waiting", id: "w1", reason: "busy" } : { state: "granted", id: "w1" });
  }) as unknown as typeof fetch;
  Date.now = () => now;
  try {
    const lease = await acquireHeavySlotForCommand({ label: "x", base: async () => "http://s", fetchFn });
    lease?.release();
    return asked > 1;
  } finally { Date.now = real; }
}
