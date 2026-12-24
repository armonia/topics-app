/**
 * Random calls on the Bun code, recorded like the ones of its tests: the moves
 * are drawn from phrases and events that reach the branches the tests do not.
 */
import { test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Call, CLOCK_MS, type CallDeps, type CallSpec } from "./call";
import { MOUTH } from "./brain";
import { voice16k, voice24k } from "./call.testkit";

const SEEDS = Number(process.env.VOICE_FUZZ_SEEDS ?? 160);
const MOVES = 140;

const PHRASES = [
  "Pronto?", "Ciao a tutti", "mh", "ok va bene", "Dimmi tutto.", "Happy minute", "cadê?", "Quanto fa 17 per 23?",
  "Jarvis, chiudi la chiamata.", "puoi chiudere", "un attimo che cerco", "Scusa, non ho capito bene, mi ripeti?",
  "Grazie a tutti. Grazie.", "Vedi l'ultima mail che ha ricevuto", "Ehi Jarvis, leggimi la posta di oggi", "Sì.",
  "Spedisco?", "il preventivo è pronto", "Il preventivo è pronto e lo mando domani mattina", "", "   ",
  "<speaker:thought>thinking</speaker:thought> Hai ragione.", "Ok, vediamo <spea", "uno due tre uno due tre quattro",
  "Ti stavo dicendo che oggi il meteo è molto variabile", "il meteo è molto variabile", "no", "avvoli sottoagenti",
  "La fattura scade il 30 novembre.", "Fatto: quattro riunioni e due scadenze. 😀", "lo sta già gestendo?",
];

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(l: readonly T[]) => l[int(l.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function scenario(seed: number) {
  const r = rng(seed * 7919 + 13);
  let t = 1_000_000;
  const gems: { emit: (e: any) => void; mouth: boolean }[] = [];
  const pending: (() => void)[] = [];
  const later = <T>(value: () => T) => new Promise<T>((resolve) => pending.push(() => resolve(value())));
  const phrase = () => r.pick(PHRASES);
  const kind = r.pick(["incoming", "incoming", "incoming", "outgoing", "on_behalf", "callback"]);
  const direction =
    kind === "incoming" ? { kind: "incoming" as const }
    : kind === "outgoing" ? { kind: "outgoing" as const, reason: r.pick(["", "la riunione è spostata"]) }
    : { kind: "on_behalf" as const, callee: "Bea", message: "chiedile come sta", callback: kind === "callback" };
  const whisper = r.chance(0.7);
  const brain = r.chance(0.6);
  const group = kind === "incoming" && r.chance(0.2);
  const backlog = r.chance(0.15);
  const speakingKills = r.chance(0.05);
  const deps: CallDeps = {
    now: () => t,
    openGemini: (o, emit) => {
      gems.push({ emit, mouth: o.system === MOUTH });
      return { send: () => {}, close: () => {} };
    },
    gemini: { key: "K", model: r.pick(["gemini-test-live", "gemini-test-thinking"]), voice: "V", vocabulary: ["Ada"], thinkingLevel: "low", speaksWhileThinking: r.chance(0.3) },
    whisper: whisper ? () => later(() => (r.chance(0.15) ? { ok: false as const } : { ok: true as const, text: r.chance(0.2) ? null : phrase() })) : null,
    quick: r.chance(0.7) ? () => later(() => r.pick(["Mh.", "Allora…", "Un attimo.", "Sto aprendo la tua posta.", "Sto leggendo il preventivo.", "Ok, apro la mail.", "Hai ragione.", null])) : null,
    think: brain
      ? () => later(() =>
          r.chance(0.12)
            ? { ok: false as const, error: "tempo scaduto" }
            : { ok: true as const, thought: { say: r.chance(0.15) ? "" : phrase(), task: r.chance(0.3) ? "leggi la posta" : "", close: r.chance(0.07) } })
      : null,
    handoff: () => new Promise((ok, bad) => pending.push(() => (r.chance(0.2) ? bad(new Error("rifiutato dal canale")) : ok()))),
    toPeer: () => !(speakingKills && r.chance(0.002)),
    ...(backlog ? { backlogged: () => r.chance(0.05) } : {}),
    log: () => {},
    spokenNow: "sabato 14/11/2026, 18:05",
    debug: r.chance(0.2),
  };
  const spec: CallSpec = {
    id: `fuzz-${seed}`,
    persona: { name: "Ada", assistant: r.pick(["Jarvis", "Friday"]), org: r.pick(["", "Acme"]), channel: "WhatsApp", agentLabel: r.pick(["", "Claude"]) },
    direction,
    record: r.chance(0.1) ? join(mkdtempSync(join(tmpdir(), "voice-fuzz-")), "c.wav") : null,
    group,
    speed: r.pick([1, 1, 1.12, 1.5, 0.8]),
    fillers: r.chance(0.7) ? Array.from({ length: 7 }, (_, i) => voice16k(1500 + i * 100, 3000)) : [],
    previous: r.chance(0.2) ? { lines: ["Ada: e il preventivo?"], dropped: r.chance(0.5), agoMin: 3 } : null,
  };
  const call = new Call(spec, deps);
  const main = () => gems.find((g) => !g.mouth)!;
  const mouth = () => gems.find((g) => g.mouth);
  const emit = async (e: any) => (main().emit(e), await flush());
  const mouthQueue: number[] = [];
  let phase = 0;
  const say = (ms: number, amp: number) => {
    const v = voice16k(ms * 16, amp, phase);
    phase += v.length;
    for (const s of v) mouthQueue.push(s);
  };
  const advance = async (ms: number) => {
    for (let k = 0; k < Math.round(ms / CLOCK_MS); k++) {
      t += CLOCK_MS;
      const frame = new Int16Array(960);
      frame.set(mouthQueue.splice(0, 960));
      call.peerAudio(frame);
      call.tick();
      await flush();
    }
  };
  const resolve = async () => {
    const [p] = pending.splice(r.chance(0.8) ? 0 : r.int(pending.length), 1);
    p?.();
    await flush();
  };
  await emit({ type: "ready", resumed: false });
  mouth()?.emit({ type: "ready", resumed: false });
  if (r.chance(0.8)) call.answered();
  if (r.chance(0.8)) {
    await advance(120);
    await emit({ type: "said", text: "Ciao Ada, dimmi." });
    await emit({ type: "audio", pcm: voice24k(400) });
    await emit({ type: "generationDone" });
    await emit({ type: "turnComplete" });
    await advance(900);
  }
  let calls = 0;
  for (let i = 0; i < MOVES; i++) {
    const move = r.int(32);
    if (move < 5) await advance(r.pick([60, 180, 420, 900, 1600, 2600]));
    else if (move === 5) await advance(r.chance(0.3) ? r.pick([9000, 35_000, 65_000]) : 4200);
    else if (move < 9) say(r.pick([120, 420, 900, 2400]), r.pick([200, 900, 8000, 20_000]));
    else if (move < 11) await emit({ type: "heard", text: phrase() });
    else if (move < 13) await emit({ type: "said", text: phrase() });
    else if (move < 15) await emit({ type: "audio", pcm: voice24k(r.pick([40, 200, 700, 2000]), r.pick([3000, 9000])) });
    else if (move === 15) await emit({ type: "generationDone" });
    else if (move === 16) await emit({ type: "turnComplete" });
    else if (move === 17) await emit(r.chance(0.5) ? { type: "interrupted" } : { type: "usage", usage: { inAudio: r.int(900), inText: r.int(900), outAudio: r.int(900), outText: r.int(90) } });
    else if (move < 21) {
      const name = r.pick(["chiedi_a_jarvis", "chiedi_a_jarvis", "affida_a_jarvis", "chiudi_chiamata", "velocita", "altro"]);
      const args = { frase: phrase(), compito: "le ultime mail", esito: r.pick(["", "ha detto che va bene"]), valore: r.pick([0.5, 1, 1.27, 1.375, 3, "x"]) };
      await emit({ type: "toolCall", id: `c${++calls}`, name, args });
    } else if (move < 25) await resolve();
    else if (move === 25) call.reply(phrase() || "Fatto.");
    else if (move === 26) call.progress(Array.from({ length: r.int(6) }, (_, k) => `Bash: step ${k}`));
    else if (move === 27) {
      mouth()?.emit(r.chance(0.7) ? { type: "audio", pcm: voice24k(300) } : r.chance(0.5) ? { type: "generationDone" } : { type: "turnComplete" });
      await flush();
    } else if (move === 28) await emit({ type: "ready", resumed: true });
    else if (move === 29 && r.chance(0.3)) call.answered();
    else if (move === 30) call.memory();
    else if (move === 31 && r.chance(0.06)) {
      if (r.chance(0.3)) mouth()?.emit({ type: "gone", why: "chiusa" });
      else if (r.chance(0.5)) call.endedByPeer("riattaccato");
      else if (r.chance(0.5)) call.shutdown();
      else await emit({ type: "gone", why: "chiusa 1007: bad setup" });
      await flush();
    }
  }
  while (pending.length > 0) await resolve();
  if (r.chance(0.5)) {
    say(900, 8000);
    await advance(600);
    call.endedByPeer("riattaccato");
  } else call.shutdown();
  // on behalf the Bun epilogue is one microtask late even with nothing to wait for
  await flush();
  call.memory();
  await flush();
  while (pending.length > 0) await resolve();
  await Promise.race([call.done, Bun.sleep(3500)]);
}

test(
  "random calls",
  async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      (globalThis as any).__tapeLabel = `seed ${seed}`;
      await scenario(seed);
    }
  },
  300_000,
);
