/**
 * Writes down every call and every bridge session the Bun code runs: what went
 * in (ticks, audio, Gemini events, results) and what came out, in order. The
 * parity test copies this next to a copy of the Bun module, so that the module's
 * own tests record their calls; the Rust driver then replays the same inputs.
 *
 * `./call.real` and `./bridge.real` are the Bun files under their copied names.
 */
import { readFileSync } from "node:fs";
import { Call as RealCall } from "./call.real";
import { VoiceBridgeSession as RealSession } from "./bridge.real";
import { MOUTH } from "./brain";
import { hashBytes } from "./recorder-hash";
import { i16ToLe } from "./audio/pcm";
import { deviceTimeZone } from "../../lib/device-time-zone";

export const tapes: Tape[] = [];
/** The bridge whose entry point is running: a call built there records into its tape. */
let bridging: Tape | null = null;

export function encodePcm(s: ArrayLike<number>): string | { z: number } {
  for (let i = 0; i < s.length; i++) if (s[i] !== 0) return Buffer.from(i16ToLe(s)).toString("base64");
  return { z: s.length };
}
export { hashBytes };
const hash = (s: ArrayLike<number>) => hashBytes(i16ToLe(s));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const event = (e: any) => (e.type === "audio" ? { type: "audio", pcm: encodePcm(e.pcm) } : clone(e));
const command = (c: any) => (c.type === "audio" ? { type: "audio", pcm: hash(c.pcm) } : clone(c));

export function outcomeRecord(o: any): Record<string, unknown> {
  let recording: string | null = null;
  try {
    if (o.recording) recording = hashBytes(readFileSync(o.recording));
  } catch {
    /* already removed by the test */
  }
  return clone({ ...o, recording });
}

export class Tape {
  entries: any[] = [];
  outcome: unknown = null;
  t = 0;
  wall = 0;
  muted = 0;
  private jobs = 0;
  clock: () => number = () => performance.now();
  head: Record<string, unknown> = {};
  constructor(readonly kind: "call" | "bridge", readonly label: string) {
    tapes.push(this);
  }
  in(op: Record<string, unknown>): void {
    this.t = this.clock();
    this.entries.push({ in: { ...op, t: this.t } });
  }
  out(o: Record<string, unknown>): void {
    this.entries.push(o);
  }
  toJSON() {
    return { kind: this.kind, label: this.label, ...this.head, entries: this.entries, outcome: this.outcome };
  }

  wrap(deps: any): any {
    const call = this.kind === "call";
    this.clock = deps.now.bind(deps);
    // behind a bridge the instant is the one of the message being handled
    if (call) this.t = this.clock();
    const thenable = (real: Promise<any>, ok: (v: any) => void, bad?: (e: any) => void) => ({
      then: (good: any, fail: any) =>
        real.then(
          (v) => (ok(v), good ? good(v) : v),
          (e) => {
            bad?.(e);
            if (fail) return fail(e);
            throw e;
          },
        ),
    });
    const job = (out: Record<string, unknown>) => {
      const id = ++this.jobs;
      if (call || out.out !== "handoff") this.out({ ...out, job: id });
      return id;
    };
    return {
      now: () => this.t,
      gemini: deps.gemini,
      spokenNow: deps.spokenNow,
      debug: deps.debug,
      openGemini: (o: any, onEvent: any) => {
        const line = o.system === MOUTH ? "mouth" : "main";
        this.out(clone({
          out: "open", line, key: o.key, model: o.model, system: o.system, tools: o.tools, voice: o.voice,
          vocabulary: o.vocabulary, thinkingLevel: o.thinkingLevel, speaksWhileThinking: o.speaksWhileThinking,
        }));
        const inner = deps.openGemini(o, (e: any) => {
          this.in({ op: line === "main" ? "gemini" : "mouth", event: event(e) });
          onEvent(e);
        });
        return {
          send: (c: any) => (this.out({ out: "send", line, cmd: command(c) }), inner.send(c)),
          close: () => (this.out({ out: "close", line }), inner.close()),
        };
      },
      whisper: deps.whisper
        ? (pcm: Int16Array) => {
            const id = job({ out: "whisper", pcm: hash(pcm) });
            return thenable(deps.whisper(pcm), (result) => this.in({ op: "whisper_done", job: id, result: clone(result) }));
          }
        : null,
      quick: deps.quick
        ? (prompt: [string, string]) => {
            const id = job({ out: "quick", system: prompt[0], user: prompt[1] });
            return thenable(deps.quick(prompt), (line) => this.in({ op: "quick_done", job: id, line }));
          }
        : null,
      think: deps.think
        ? (system: string, user: string) => {
            const id = job({ out: "think", system, user });
            return thenable(deps.think(system, user), (result) => this.in({ op: "think_done", job: id, result: clone(result) }));
          }
        : null,
      handoff: (task: string) => {
        const id = job({ out: "handoff", task });
        // behind a bridge the channel's own messages resolve it: they are the input
        return thenable(
          deps.handoff(task),
          () => call && this.in({ op: "handoff_done", job: id, ok: true }),
          (e) => call && this.in({ op: "handoff_done", job: id, ok: false, error: e instanceof Error ? e.message : String(e) }),
        );
      },
      toPeer: (chunk: Int16Array) => {
        const ok = deps.toPeer(chunk);
        if (call) this.out({ out: "peer", pcm: hash(chunk), ok });
        return ok;
      },
      backlogged: deps.backlogged
        ? () => {
            const v = deps.backlogged();
            if (call) this.out({ out: "backlogged", v });
            return v;
          }
        : undefined,
      log: (name: string, data: unknown) => {
        if (call) this.out({ out: "log", event: name, data: clone(data) });
        deps.log(name, data);
      },
    };
  }
}

const label = () => (globalThis as any).__tapeLabel ?? "";

export class Call extends RealCall {
  private readonly tape: Tape;

  constructor(spec: any, deps: any) {
    const tape = bridging ?? new Tape("call", label());
    const wrapped = tape.wrap(deps);
    const head = {
      spec: clone({ ...spec, fillers: spec.fillers.map(encodePcm), previous: spec.previous ?? null }),
      t: tape.t,
      hasBacklogged: !!deps.backlogged,
      cfg: clone({
        key: deps.gemini.key, model: deps.gemini.model, voice: deps.gemini.voice, vocabulary: deps.gemini.vocabulary,
        thinkingLevel: deps.gemini.thinkingLevel, speaksWhileThinking: deps.gemini.speaksWhileThinking,
        whisper: !!deps.whisper, quick: !!deps.quick, think: !!deps.think, spokenNow: deps.spokenNow, debug: !!deps.debug,
      }),
    };
    if (tape.kind === "call") tape.head = head;
    else Object.assign(tape.head, { callId: spec.id, fillers: head.spec.fillers, previous: head.spec.previous });
    super(spec, wrapped);
    this.tape = tape;
    if (tape.kind === "call") tape.head.recordFails = tape.entries.some((e) => e.event === "registrazione_fallita");
    void this.done.then((o) => {
      if (tape.kind === "call") tape.outcome = outcomeRecord(o);
    });
  }

  private input(op: Record<string, unknown>): void {
    if (!this.tape.muted) this.tape.in(op);
  }
  override tick() {
    // the clock is an input even when a bridge starts it from inside `start`
    this.tape.in({ op: "tick" });
    super.tick();
  }
  override peerAudio(f: ArrayLike<number>) {
    this.input({ op: "peer", pcm: encodePcm(f) });
    super.peerAudio(f);
  }
  override answered() {
    this.input({ op: "answered" });
    super.answered();
  }
  override reply(text: string) {
    this.input({ op: "reply", text });
    super.reply(text);
  }
  override progress(steps: string[]) {
    this.input({ op: "progress", steps: [...steps] });
    super.progress(steps);
  }
  override endedByPeer(why: string) {
    this.input({ op: "endedByPeer", why });
    super.endedByPeer(why);
  }
  override shutdown() {
    this.input({ op: "shutdown" });
    super.shutdown();
  }
  override memory() {
    if (this.tape.kind === "call") this.input({ op: "memory" });
    const m = super.memory();
    const who = this.tape.kind === "bridge" ? { out: "remember", who: (this as any).spec.persona.name } : { out: "memory" };
    this.tape.out(clone({ ...who, lines: m.lines, dropped: m.dropped }));
    return m;
  }
  protected override reinject(e: any) {
    this.reinjected.push(e);
    queueMicrotask(() => {
      this.tape.in({ op: "reinjected" });
      const next = this.reinjected.shift();
      if (next) this.onGemini(next);
    });
  }
  protected override finish(reason: string, ours: boolean) {
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) =>
      real(ms === 3000 ? () => (this.tape.in({ op: "epilogue_timeout" }), fn(...rest)) : () => fn(...rest), ms)) as any;
    try {
      super.finish(reason, ours);
    } finally {
      globalThis.setTimeout = real;
    }
  }
}

export class VoiceBridgeSession extends RealSession {
  private readonly tape: Tape;

  constructor(sock: any, deps: any = {}) {
    const tape = new Tape("bridge", label());
    tape.clock = deps.now ?? (() => performance.now());
    super(
      {
        send: (d: string | Uint8Array) => {
          tape.out(typeof d === "string" ? { out: "text", m: JSON.parse(d) } : { out: "binary", pcm: hashBytes(d) });
          sock.send(d);
        },
        close: (code?: number, reason?: string) => {
          tape.out({ out: "socket_close", code, reason });
          sock.close(code, reason);
        },
        bufferedAmount: sock.bufferedAmount?.bind(sock),
      },
      { ...deps, note: (line: string) => {
        // the fillers are the host's in the port: their notes are not the bridge's
        if (!line.startsWith("voce: intercalare")) tape.out({ out: "note", line });
        deps.note?.(line);
      } },
    );
    this.tape = tape;
    tape.head = { home: deps.voiceHome ?? null, settings: deps.settings ?? null, brain: !!deps.complete?.(), zone: deviceTimeZone(), wall: Date.now() };
  }

  private enter(op: Record<string, unknown>, run: () => void): void {
    this.tape.in(op);
    this.tape.muted++;
    bridging = this.tape;
    try {
      run();
    } finally {
      this.tape.muted--;
      bridging = null;
    }
  }
  override onText(raw: string) {
    this.enter({ op: "text", raw }, () => super.onText(raw));
  }
  override onBinary(bytes: Uint8Array) {
    this.enter({ op: "binary", bytes: Buffer.from(bytes).toString("base64") }, () => super.onBinary(bytes));
  }
  override onClose() {
    this.enter({ op: "close" }, () => super.onClose());
  }
}

// the channel's handoff timer lives in the bridge: its firing is an input too
const handoff = (RealSession.prototype as any).handoff;
(VoiceBridgeSession.prototype as any).handoff = function (this: any, callId: string, task: string) {
  const real = globalThis.setTimeout;
  const id = `${callId}:${this.handoffN + 1}`;
  globalThis.setTimeout = ((fn: any, ms?: number) => real(() => (this.tape.in({ op: "handoff_timeout", id }), fn()), ms)) as any;
  try {
    return handoff.call(this, callId, task);
  } finally {
    globalThis.setTimeout = real;
  }
};
