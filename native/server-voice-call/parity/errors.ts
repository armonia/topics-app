/**
 * The failures of a call and of the bridge, run on the Bun code and recorded:
 * every door of the two gets something wrong, late or broken.
 */
import { test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { World, voice16k, voice24k, type WorldOptions } from "./call.testkit";
import { VoiceBridgeSession, type BridgeDeps } from "./bridge";
import { Call } from "./call";
import type { GeminiEvent } from "./gemini";
import { voiceSettings } from "./config";

const failing = () => Promise.reject(new Error("rifiutato dal canale"));

async function lateEverything(w: World) {
  for (const p of w.thinks.splice(0)) p.resolve({ ok: true, thought: { say: "Tardi.", task: "x", close: true } });
  for (const p of w.whispers.splice(0)) p.resolve({ ok: false });
  for (const p of w.quicks.splice(0)) p.resolve("Mh.");
  await w.flush();
}

test("a call over takes nothing more", async () => {
  const w = new World({ brain: true, whisper: true, quick: true });
  await w.greet();
  w.say(1200);
  await w.advance(2400);
  w.main.emit({ type: "toolCall", id: "c1", name: "chiedi_a_jarvis", args: { frase: "leggi la posta" } });
  await w.flush();
  w.call.shutdown();
  await w.advance(240);
  w.call.peerAudio(voice16k(960));
  w.call.tick();
  w.call.answered();
  w.call.reply("Fatto.");
  w.call.progress(["Bash: ls"]);
  w.call.endedByPeer("riattaccato");
  w.call.shutdown();
  w.geminiSays(200, "Tardi.", { turn: true });
  w.mouth?.emit({ type: "audio", pcm: voice24k(100) });
  await lateEverything(w);
  w.call.memory();
});

test("handoffs that do not leave, through each of the three doors", async () => {
  for (const brain of [false, true]) {
    const w = new World({ brain, handoff: failing });
    await w.greet();
    w.main.emit({ type: "toolCall", id: "c1", name: brain ? "chiedi_a_jarvis" : "affida_a_jarvis", args: { frase: "leggi", compito: "leggi" } });
    await w.flush();
    if (brain) w.thinks[0]!.resolve({ ok: true, thought: { say: "Ci guardo.", task: "leggi", close: false } });
    await w.advance(600);
    if (brain) {
      w.main.emit({ type: "toolCall", id: "c2", name: "chiedi_a_jarvis", args: { frase: "e il backup?" } });
      await w.flush();
      w.thinks.at(-1)!.resolve({ ok: false, error: "tempo scaduto" });
      await w.advance(600);
    }
    w.call.shutdown();
    await w.flush();
  }
});

test("broken tool calls and a broken line", async () => {
  const w = new World({ fillers: [] });
  await w.greet();
  w.main.emit({ type: "toolCall", id: "", name: "", args: {} });
  w.main.emit({ type: "toolCall", id: "v", name: "velocita", args: { valore: "veloce" } });
  w.main.emit({ type: "toolCall", id: "v2", name: "velocita", args: { valore: 1.375 } });
  w.main.emit({ type: "toolCall", id: "a", name: "affida_a_jarvis", args: { compito: 7 } });
  await w.flush();
  w.main.emit({ type: "toolCall", id: "h", name: "chiudi_chiamata", args: { esito: "è ".repeat(900) } });
  w.main.emit({ type: "interrupted" });
  w.main.emit({ type: "gone", why: "chiusa 1007: bad setup" });
  await w.flush();
});

test("whisper down on a phrase, on a check and on what was said over the greeting", async () => {
  const w = new World({ whisper: true, direction: { kind: "incoming" } });
  w.main.emit({ type: "ready", resumed: false });
  await w.advance(60);
  w.geminiSays(2400, "Ciao Ada, dimmi pure tutto quello che ti serve oggi.", { turn: true });
  w.say(900);
  await w.advance(1800);
  for (const p of w.whispers.splice(0)) p.resolve({ ok: false });
  await w.advance(3600);
  for (const p of w.whispers.splice(0)) p.resolve({ ok: false });
  w.say(1200);
  await w.advance(2400);
  for (const p of w.whispers.splice(0)) p.resolve({ ok: true, text: null });
  await w.advance(600);
  w.geminiSays(3000, "Ti spiego tutto con calma, partendo dal principio della faccenda.", { turn: true });
  w.say(1500);
  await w.advance(4200);
  w.call.shutdown();
  await w.flush();
});

test("a call on behalf whose whisper never answers, or answers late", async () => {
  for (const answer of [false, true]) {
    const o: WorldOptions = { whisper: true, direction: { kind: "on_behalf", callee: "Bea", message: "come sta", callback: true } };
    const w = new World(o);
    await w.greet();
    w.say(1200);
    await w.advance(600);
    w.call.endedByPeer("riattaccato");
    if (answer) for (const p of w.whispers.splice(0)) p.resolve({ ok: true, text: "Sto bene, grazie di avermelo chiesto." });
    await w.call.done;
  }
});

test("a phone that closed the audio, and a recording that cannot be made", async () => {
  const blocked = join(mkdtempSync(join(tmpdir(), "voice-blocked-")), "file");
  writeFileSync(blocked, "");
  let emit: (e: GeminiEvent) => void = () => {};
  const call = new Call(
    { id: "shut", persona: { name: "Ada", assistant: "Jarvis", org: "", channel: "WhatsApp", agentLabel: "" }, direction: { kind: "incoming" }, record: join(blocked, "c.wav"), group: false, speed: 1, fillers: [] },
    {
      now: () => 1_000_000,
      openGemini: (_o, e) => ((emit = e), { send: () => {}, close: () => {} }),
      gemini: { key: "K", model: "m", voice: "V", vocabulary: [], thinkingLevel: "low", speaksWhileThinking: false },
      whisper: null,
      quick: null,
      think: null,
      handoff: async () => {},
      toPeer: () => false,
      log: () => {},
      spokenNow: "sabato 14/11/2026, 18:05",
    },
  );
  emit({ type: "ready", resumed: false });
  call.tick();
  call.tick();
});

function socket() {
  return { send: () => {}, close: () => {} };
}

function bridge(env: Record<string, string> = {}, extra: Partial<BridgeDeps> = {}) {
  const home = mkdtempSync(join(tmpdir(), "voice-errors-"));
  const gems: { emit(e: unknown): void }[] = [];
  const session = new VoiceBridgeSession(socket(), {
    settings: voiceSettings({ GEMINI_API_KEY: "test-key", ...env }),
    voiceHome: home,
    openGemini: (_o, emit) => (gems.push({ emit: emit as (e: unknown) => void }), { send: () => {}, close: () => {} }),
    convert: async () => false,
    note: () => {},
    clock: () => () => {},
    handoffTimeoutMs: 40,
    ...extra,
  });
  return { session, gems };
}

const start = { type: "start", name: "Ada", direction: { kind: "incoming" } };

test("what the bridge refuses", async () => {
  const bad: unknown[] = [
    { type: "reply", text: "x" },
    { type: "start" },
    { ...start, name: "   " },
    { ...start, direction: 3 },
    { ...start, direction: null },
    { ...start, direction: { kind: "on_behalf", callee: "Bea" } },
    null,
    7,
    "start",
    [1],
  ];
  for (const m of bad) bridge().session.onText(JSON.stringify(m));
  bridge().session.onText("{not json");
  bridge().session.onText("");
  bridge({ GEMINI_API_KEY: "" }).session.onText(JSON.stringify(start));
  const b = bridge();
  b.session.onBinary(new Uint8Array([1, 2, 3]));
  b.session.onClose();
  // a brain nobody can run
  bridge({ TOPICS_VOICE_BRAIN_MODEL: "m" }).session.onText(JSON.stringify({ ...start, record: false }));
});

test("a session that gets every message wrong", async () => {
  const { session, gems } = bridge({ TOPICS_VOICE_TZ: "Mars/Olympus" });
  const send = (m: unknown) => session.onText(JSON.stringify(m));
  send({ ...start, direction: { kind: "on_behalf", callee: "../Bea Ü", message: "ciao" }, speed: 99, channel: " " });
  gems[0]!.emit({ type: "ready", resumed: false });
  send({ type: "answered" });
  send({ type: "progress", steps: "x" });
  send({ type: "progress", steps: [1, null] });
  send({ type: "reply", text: "   " });
  send({ type: "reply" });
  send({ type: "handoff_ok" });
  send({ type: "handoff_ok", id: "nobody" });
  send({ type: "nonsense" });
  send({});
  session.onBinary(new Uint8Array([1]));
  send({ type: "ended", why: 3 });
  await Bun.sleep(20);
});

test("handoffs that time out, are refused, or lose the socket", async () => {
  for (const end of ["timeout", "handoff_err", "close"]) {
    const { session, gems } = bridge();
    session.onText(JSON.stringify({ ...start, id: "c" }));
    gems[0]!.emit({ type: "ready", resumed: false });
    gems[0]!.emit({ type: "toolCall", id: "t1", name: "affida_a_jarvis", args: { compito: "x" } });
    if (end === "handoff_err") session.onText(JSON.stringify({ type: "handoff_err", id: "c:1" }));
    if (end === "close") session.onClose();
    await Bun.sleep(80);
    session.onText(JSON.stringify(start));
    session.onClose();
    await Bun.sleep(10);
  }
});
