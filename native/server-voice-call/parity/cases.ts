/** Every plain function of the Bun module with the arguments both sides get. `error` marks a failure case. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pcm from "../../../server/services/voice-call/audio/pcm";
import * as natural from "../../../server/services/voice-call/audio/natural";
import * as record from "../../../server/services/voice-call/audio/record";
import * as whisper from "../../../server/services/voice-call/audio/whisper";
import * as brain from "../../../server/services/voice-call/brain";
import * as prompts from "../../../server/services/voice-call/prompts";
import * as rules from "../../../server/services/voice-call/call-rules";
import * as gemini from "../../../server/services/voice-call/gemini";
import * as config from "../../../server/services/voice-call/config";
import * as memory from "../../../server/services/voice-call/call-memory";
import * as fillers from "../../../server/services/voice-call/fillers";
import * as bridge from "../../../server/services/voice-call/bridge";
import { runClock } from "../../../server/services/voice-call/call";
import { deviceTimeZone } from "../../../server/lib/device-time-zone";
import { hashBytes } from "./recorder-hash";

export interface Case {
  name: string;
  fn: string;
  args: unknown[];
  rustArgs?: () => unknown[];
  bun: () => unknown;
  error: boolean;
  /** the Rust functions this case goes through */
  of: string[];
  /** takes the temporary folders out of the Rust answer */
  scrub?: (reply: unknown) => unknown;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const enc = (s: ArrayLike<number>) => b64(pcm.i16ToLe(s));
const hash = (s: ArrayLike<number>) => hashBytes(pcm.i16ToLe(s));
const tone = (n: number, amp: number, step = 0.2) => Int16Array.from({ length: n }, (_, i) => Math.trunc(Math.sin(i * step) * amp));
const noise = (n: number, amp: number) => {
  let v = 3;
  return Int16Array.from({ length: n }, () => ((v = (Math.imul(v, 1664525) + 1013904223) >>> 0), ((v >>> 16) % (2 * amp + 1)) - amp));
};

const ADA = { name: "Ada", assistant: "Jarvis", org: "", channel: "WhatsApp", agentLabel: "" };
const BOSS = { name: "Bea", assistant: "Friday", org: "Acme", channel: "Telegram", agentLabel: "Claude" };
const EMPTY = { name: "", assistant: "", org: "", channel: "", agentLabel: "" };
const DIRECTIONS: prompts.Direction[] = [
  { kind: "incoming" },
  { kind: "outgoing", reason: "" },
  { kind: "outgoing", reason: "  la riunione è spostata  " },
  { kind: "on_behalf", callee: "Mamma", message: "chiedile come sta", callback: false },
  { kind: "on_behalf", callee: "", message: "", callback: true },
];

const TEXTS = [
  "", " ", "\u{feff}\u{a0} ", "\u{85}", "Pronto?", "PRONTO", "Sì, ciao!", "ciao a tutti", "ciao Ada", "ciao a tutti quanti voi altri", "mh", "Ok, va bene.", "no", "ma",
  "Dimmi tutto.", "Happy minute", "cadê?", "기다려.", "So, ich kann so gerne", "ah ho capito", "Quanto fa 17 per 23?", "Quanto fa 17 * 23?", "17 23",
  "Jarvis, chiudi la chiamata.", "giarvis senti", "Yarvis", "J.a.r.v.i.s", "Ehi Friday", "PUOI CHIUDERE", "quindi pure la conversazione", "non chiudere ancora",
  "un attimo che cerco", "UN ATTIMINO", "resta in linea", "unattimo", "àun momento", "un momentoè", "Grazie.", " Grazie a tutti. Grazie.", "Grazie per l'ascolto!", "Grazie… grazie a tutti?",
  "Sottotitoli creati da Amara.org", "Basta così, grazie.", "...", "Ti stavo dicendo che oggi il meteo è stato molto variabile", "il meteo è stato molto variabile",
  "<\\speaker:thought>The user says.</speaker:thought> Hai ragione.", "<thought>a</thought><THOUGHT>b", "<\\ speaker : thought >x< / speaker : thought >y", "Ok, vediamo <spea", "a < b e c > d",
  "<no speech> {pause} < No-Speech >{ PAUSE }", "Scusa, non ho capito bene: Scusa, non ho capito bene: mi hai chiesto del preventivo?", "Va bene, va bene, ci penso io.",
  "uno due tre uno due tre uno due tre", "A b c. a B C! resto", "è già così è già così 😀 è già così", "Mi scuso, non lo so.", "Hai ragione, ci sto lavorando.", "  hai ragione", "Ok, apro le mail.",
  "ok ti dico", "OK, LA guardo", "controllo", "ricontrollo", "Leggerò", "Ci penso", "prendonè", "Ripeto", "Cosa?", "mi hai fatto aspettare", "Dov'È finito", "GIÀ fatto", "eh no lo capirai",
  "İstanbul ΟΔΟΣ ſ K", "sì\tsì\nsì", "😀😀😀😀😀", "x".repeat(4000),
];
const WEIRD = ["", " ", "{", "}", "null", "[1]", "\"x\"", "{}", "{\"a\":", "not json"];

export function pureCases(root: string): Case[] {
  const out: Case[] = [];
  const add = (of: string[], fn: string, args: unknown[], bun: () => unknown, error = false, rustArgs?: () => unknown[]) =>
    out.push({ name: `${fn} #${out.length}`, fn, args, bun, error, of, rustArgs });
  const dir = (name: string) => {
    const d = join(root, "cases", name);
    mkdirSync(d, { recursive: true });
    return d;
  };

  // ─── the JavaScript behaviours ──────────────────────────────────────────
  for (const t of TEXTS) {
    const error = t.length === 0 || /[\u{85}\u{feff}]/u.test(t);
    add(["trim"], "jsTrim", [t], () => t.trim(), error);
    add(["words"], "jsWords", [t], () => t.split(/\s+/).filter(Boolean), error);
    add(["is_space"], "isSpace", [t], () => /^\s/.test(t), error);
  }
  for (const n of [0, -0.4, 0.5, -0.5, -1.5, 2.5, 0.49999999999999994, 1e20]) add(["round"], "jsRound", [n], () => Math.round(n), true);
  for (const n of [0, 1, 1.125, 1.375, 0.8, 1.6, 1.005, 1.1200000047683716, 9.995, -1.125, 99.999, 1e22, 1e-7]) add(["to_fixed2"], "toFixed2", [n], () => n.toFixed(2), true);
  for (const n of [null, 0, 1, -1.5, 1e21, 1e-7, 1.1200000047683716, 123456789012]) {
    add(["number"], "jsNumber", [n], () => String(n === null ? NaN : n), n === null);
    add(["num"], "jsNum", [n], () => (n === null ? null : n), n === null);
  }
  for (const v of [{ a: [1, 2.5, 1.0, -0, null, true], b: "è\n\"\u0001</>", c: {} }, [], "x"]) add(["stringify"], "jsStringify", [v], () => JSON.stringify(v), true);
  for (const s of ["", " 10 ", "0", "-3", "1e2", "0x10", "0b11", "Infinity", "-Infinity", "inf", "nan", "ten", "1_000", ".5", "5.", "--1", "0x", "+4"]) add(["parse_number"], "parseNumber", [s], () => String(Number(s)), true);
  for (const [s, n] of [["", 3], ["abc", 0], ["abc", 9], ["ab😀cd", 4], ["èèè", 2]] as const) {
    add(["slice_units"], "sliceUnits", [s, n], () => s.slice(0, n), true);
    add(["take_chars"], "takeChars", [s, n], () => [...s].slice(0, n).join(""), true);
  }
  for (const s of ["", "AAAB", "AAA", "A", "@@AA AB\n", "-_-_", "+/+/", "AA==AA", "è€"]) add(["decode_base64_lenient"], "base64", [s], () => b64(Buffer.from(s, "base64")), true);
  for (const k of ["", "K", "a b&c=d?#/è!'()*~"]) add(["live_url"], "liveUrl", [k], () => `${gemini.LIVE_URL}?key=${encodeURIComponent(k)}`, true);

  // ─── audio/pcm.ts ───────────────────────────────────────────────────────
  for (const bytes of [[], [1], [1, 2, 3], [255, 127, 0, 128]]) add(["i16_from_le"], "i16FromLe", [b64(new Uint8Array(bytes))], () => enc(pcm.i16FromLe(new Uint8Array(bytes))), bytes.length % 2 === 1);
  add(["i16_to_le"], "i16ToLe", [enc([])], () => enc([]), true);
  add(["i16_to_le"], "i16ToLe", [enc([1, -1, 32767, -32768])], () => enc([1, -1, 32767, -32768]));
  for (const x of [0, 0.5, -0.5, 1.5, -2.5, 40000, -40000, 1e300]) add(["to_i16"], "toI16", [x], () => pcm.toI16(x), Math.abs(x) > 32767);
  const chunked = (input: Int16Array, sizes: number[]) => {
    const parts: Int16Array[] = [];
    for (let i = 0, k = 0; i < input.length; k++) parts.push(input.slice(i, (i += Math.max(1, sizes[k % sizes.length]!))));
    return parts;
  };
  for (const [parts, error] of [[chunked(tone(24000, 8000, 0.11), [337, 1, 5000]), false], [[new Int16Array(0), new Int16Array([5]), new Int16Array(0)], true], [chunked(noise(9000, 32767), [480]), true]] as const) {
    add(["push", "new"], "resample", [parts.map(enc)], () => ((r) => parts.map((p) => enc(r.push(p))))(new pcm.Resampler()), error);
  }
  for (const [parts, error] of [[[640, 640, 640, 100, 960, 2000].map((n) => tone(n, 3000)), false], [[0, 1, 0].map((n) => tone(n, 1)), true]] as const) {
    add(["push"], "frames", [parts.map(enc)], () => ((f) => parts.map((p) => f.push(p).map(enc)))(new pcm.FrameBuilder()), error);
  }
  const playback = [["state"], ["next"], ["push", enc(tone(1060, 100))], ["next"], ["next"], ["state"], ["done"], ["next"], ["next"], ["push", enc([])], ["next"], ["push", enc(tone(10, 5))], ["clear"], ["clear"], ["state"]] as const;
  add(["push", "clear", "is_playing", "queued_ms", "next_frame"], "playback", [playback], () => {
    const q = new pcm.PlaybackQueue();
    return playback.map(([op, data]) => {
      if (op === "push") return void q.push(pcm.i16FromLe(Buffer.from(data!, "base64"))) ?? null;
      if (op === "clear") return q.clear();
      if (op === "done") return void (q.turnDone = true) ?? null;
      if (op === "next") return ((f) => (f ? enc(f) : null))(q.nextFrame());
      return [q.isPlaying(), q.queuedMs()];
    });
  }, true);
  for (const f of [new Int16Array(0), new Int16Array(960), tone(960, 1), tone(960, 32767), noise(960, 300), new Int16Array(3).fill(-32768)]) add(["level_db"], "levelDb", [enc(f)], () => pcm.levelDb(f), f.length === 0 || f.every((s) => s === 0));
  const frames = [
    ...[0, 0, 0].map(() => new Int16Array(960)), tone(960, 20000), tone(960, 9000), tone(960, 700), tone(960, 20000), tone(960, 20000), tone(960, 20000), tone(960, 20000),
    ...Array.from({ length: 24 }, () => new Int16Array(960)), ...Array.from({ length: 70 }, () => noise(960, 3000)), tone(960, 25000), new Int16Array(0), tone(17, 30000),
  ];
  const vadOps = [...frames.map((f) => ["push", enc(f)]), ["close"], ["push", enc(tone(960, 20000))]];
  add(["push", "levels_db", "close_gate", "barges", "quiet", "is_open"], "vad", [vadOps], () => {
    const v = new pcm.Vad();
    return vadOps.map(([op, data]) => {
      if (op !== "push") return void v.closeGate() ?? null;
      const g = v.push(pcm.i16FromLe(Buffer.from(data!, "base64")));
      const gate = g.kind === "closed" ? "closed" : g.kind === "send" ? ["send", g.frames.map(hash)] : ["end", hash(g.frame)];
      const [db, floor] = v.levelsDb();
      return [gate, v.isOpen(), v.voicedRun, v.quiet(), db, floor, v.barges(4), v.barges(0)];
    });
  }, true);

  // ─── audio/natural.ts ───────────────────────────────────────────────────
  for (const v of [null, 0, 0.79, 0.8, 1, 1.12, 1.6, 7, -3, 1e40]) add(["clamp_speed"], "clampSpeed", [v], () => natural.clampSpeed(v === null ? NaN : v), v === null || v < 0.8 || v > 1.6);
  const voice = tone(8000, 8000, 0.0707);
  for (const rate of [1, 1.005, 1.25, 0.8, 1.6, 1.1200000047683716]) {
    const ops = [...chunked(voice, [777, 5, 2000]).map((p) => ["push", enc(p)]), ["flush"], ["push", enc(voice.slice(0, 100))], ["flush"], ["push", enc(voice)], ["rate", 1], ["push", enc(voice.slice(0, 900))], ["reset"], ["flush"], ["push", enc([])], ["flush"]] as [string, any?][];
    add(["push", "flush", "reset", "new"], "stretch", [rate, ops], () => {
      const s = new natural.Stretch(rate);
      return ops.map(([op, data]) => {
        if (op === "push") return enc(s.push(pcm.i16FromLe(Buffer.from(data, "base64"))));
        if (op === "rate") return void (s.rate = data) ?? null;
        if (op === "reset") return void s.reset() ?? null;
        return enc(s.flush());
      });
    }, true);
  }
  const amb = [[960, false], [960, true], [0, true], [16000, true], [16000, true], [1, false], [960, false]] as const;
  add(["frame"], "ambience", [amb], () => ((a) => amb.map(([n, typing]) => enc(a.frame(n, typing))))(new natural.Ambience()), true);
  for (const [i, a] of TEXTS.entries()) {
    const b = TEXTS[(i * 7 + 3) % TEXTS.length]!;
    const error = a === "" || b === "";
    for (const [x, y] of [[a, b], [a, a], [b, a], ["", a], [a, ""]] as const) {
      add(["heard_wrong"], "heardWrong", [x, y], () => natural.heardWrong(x, y), error || x === "" || y === "");
      add(["echo_of"], "echoOf", [x, y], () => natural.echoOf(x, y), error || x === "" || y === "");
      add(["readings_differ"], "readingsDiffer", [x, y], () => rules.readingsDiffer(x, y), error || x === "" || y === "");
    }
    add(["whisper_noise"], "whisperNoise", [a], () => natural.whisperNoise(a), a === "");
    add(["only_greeting"], "onlyGreeting", [a, ["Ada", "Jarvis"]], () => rules.onlyGreeting(a, ["Ada", "Jarvis"]), a === "");
    add(["only_greeting"], "onlyGreeting", [a, []], () => rules.onlyGreeting(a), true);
    add(["only_listening"], "onlyListening", [a], () => rules.onlyListening(a), a === "");
    add(["asks_to_wait"], "asksToWait", [a], () => rules.asksToWait(a), a === "");
    add(["spoken_text"], "spokenText", [a], () => rules.spokenText(a), a.includes("<") || a === "");
    add(["collapse_repeats"], "collapseRepeats", [a], () => rules.collapseRepeats(a), a === "");
    add(["ack_fits"], "ackFits", [a, b], () => rules.ackFits(a, b), a === "" || b === "");
    add(["ack_fits"], "ackFits", [a, "che ne pensi"], () => rules.ackFits(a, "che ne pensi"));
    add(["names_assistant"], "namesAssistant", [a, "Jarvis"], () => prompts.namesAssistant(a, "Jarvis"), a === "");
    add(["names_assistant"], "namesAssistant", [a, ""], () => prompts.namesAssistant(a, ""), true);
    add(["names_assistant"], "namesAssistant", [a, "Friday"], () => prompts.namesAssistant(a, "Friday"));
    add(["asks_to_leave"], "asksToLeave", [a], () => prompts.asksToLeave(a), a === "");
    add(["clean_quick"], "cleanQuick", [a], () => brain.cleanQuick(a), a === "");
  }
  for (const n of [0, 1, 3, 160_000]) add(["wav_header", "wav16k"], "wavHeader", [n], () => b64(natural.wav16k(new Int16Array(n)).slice(0, 44)), n === 0);
  add(["wav16k"], "wav16k", [enc([])], () => b64(natural.wav16k([])), true);
  add(["wav16k"], "wav16k", [enc([1, -2, 3])], () => b64(natural.wav16k([1, -2, 3])));

  // ─── audio/record.ts ────────────────────────────────────────────────────
  const recording = [["heard", enc(tone(640, 30000))], ["said", enc(tone(960, 30000))], ["heard", enc(new Int16Array(60_000).fill(7))], ["said", enc(tone(960, 100))], ["said", enc([])]] as const;
  add(["create", "heard", "said", "finish"], "recorder", [recording], () => {
    const r = record.Recorder.create(join(dir("recorder"), "c.wav"));
    for (const [op, data] of recording) r[op](pcm.i16FromLe(Buffer.from(data, "base64")));
    return b64(readFileSync(r.finish()));
  });
  const blocked = join(dir("blocked"), "file");
  writeFileSync(blocked, "");
  add(["create"], "recorderCreate", [join(blocked, "c.wav")], () => {
    try {
      record.Recorder.create(join(blocked, "c.wav"));
      return true;
    } catch {
      return false;
    }
  }, true);
  for (const [i, [ok, output, converter]] of ([[false, null, true], [true, null, true], [true, "", true], [true, "aac", true], [false, "half", true], [true, "aac", false]] as const).entries()) {
    const paths = ["bun", "rust"].map((side) => join(dir(`compress-${i}-${side}`), "c.WAV"));
    for (const p of paths) writeFileSync(p, "x");
    const scrub = (v: unknown, p: string) => JSON.parse(JSON.stringify(v).replaceAll(JSON.stringify(join(p, "..")).slice(1, -1), "<d>"));
    add(["compress"], "compress", [], async () => {
      let argv: string[] | null = null;
      const result = await record.compress(paths[0]!, async (a) => {
        argv = a;
        if (output !== null) writeFileSync(a.at(-1)!, output);
        return ok;
      }, converter);
      return scrub({ result, argv, wav: existsSync(paths[0]!) }, paths[0]!);
    }, !ok || !output || !converter, () => [paths[1], ok, output, converter]);
    out.at(-1)!.scrub = (v) => scrub(v, paths[1]!);
  }
  const old = (d: string) => {
    for (const [name, age] of [["old.m4a", 40], ["fresh.m4a", 1]] as const) {
      writeFileSync(join(d, name), "a");
      const t = 1_800_000_000 - age * 86_400;
      utimesSync(join(d, name), t, t);
    }
    return d;
  };
  const sweeps = [old(dir("sweep-bun")), old(dir("sweep-rust"))];
  add(["sweep"], "sweep", [], () => (record.sweep(sweeps[0]!, record.KEEP_MS, 1_800_000_000_000), readdirSync(sweeps[0]!).sort()), false, () => [sweeps[1], record.KEEP_MS, 1_800_000_000_000]);
  add(["sweep"], "sweep", [join(root, "nowhere"), 0, 0], () => (record.sweep(join(root, "nowhere"), 0, 0), []), true);

  // ─── audio/whisper.ts ───────────────────────────────────────────────────
  for (const [key, language, samples] of [["k", null, tone(100, 9)], ["", "en", new Int16Array(0)]] as const) {
    add(["whisper_request"], "whisperRequest", [key, language, enc(samples)], async () => {
      let seen: any;
      await whisper.whisper({ key, language: language ?? undefined, fetchImpl: (async (url: string, init: any) => {
        const form = init.body as FormData;
        const file = form.get("file") as File;
        seen = { url, authorization: init.headers.Authorization, fields: Object.fromEntries(["model", "language", "response_format"].map((k) => [k, form.get(k)])), wav: hashBytes(new Uint8Array(await file.arrayBuffer())) };
        return new Response("{}");
      }) as unknown as typeof fetch }, samples);
      return seen;
    }, key === "");
  }
  const segments = (s: unknown) => JSON.stringify({ segments: s });
  const replies = [
    null, "", "not json", "{}", "[]", "null", segments("x"), segments([]), segments([null]), segments([7, "a"]), segments([{ text: " Dimmi tutto", no_speech_prob: 0.1, avg_logprob: -0.3 }, { text: "rumore", no_speech_prob: 0.9 }]),
    segments([{ text: "piano", avg_logprob: -1 }, { text: "forte", avg_logprob: -0.99, no_speech_prob: 0.5 }]), segments([{ text: "a", no_speech_prob: "0.9" }, { text: "b", no_speech_prob: null }, { text: 3 }, {}]),
    segments([{ text: "Grazie a tutti." }]), segments([{ text: "  " }]),
  ];
  for (const body of replies) {
    add(["whisper_response"], "whisperResponse", [body], () =>
      whisper.whisper({ key: "k", fetchImpl: (async () => {
        if (body === null) throw new Error("offline");
        return new Response(body);
      }) as unknown as typeof fetch }, [0]), true);
  }

  // ─── brain.ts ───────────────────────────────────────────────────────────
  const lines = [...Array.from({ length: 45 }, (_, i) => ["Ada", `frase ${i}`]), ["Jarvis", "  "], ["", "  x  "]];
  add(["push", "render"], "dialog", [lines], () => {
    const d = new brain.Dialog();
    for (const [who, text] of lines) d.push(who!, text!);
    return [d.lines, d.render()];
  }, true);
  for (const p of [ADA, BOSS, EMPTY]) {
    const error = p === EMPTY;
    add(["system"], "system", [p, "sabato"], () => brain.system(p, "sabato"), error);
    add(["group_prompt"], "groupPrompt", [p], () => prompts.groupPrompt(p), error);
    add(["group_opening"], "groupOpening", [p], () => prompts.groupOpening(p), error);
    add(["recorded_notice"], "recordedNotice", [p], () => prompts.recordedNotice(p), error);
    add(["identity"], "identity", [error ? "" : "gemini-live", p], () => prompts.identity(error ? "" : "gemini-live", p), error);
    for (const on of [false, true]) {
      add(["voice_prompt"], "voicePrompt", [p, "sabato", on], () => prompts.voicePrompt(p, "sabato", on), error);
      add(["voice_tools"], "voiceTools", [p, on], () => prompts.voiceTools(p, on), error);
    }
    for (const d of DIRECTIONS) {
      add(["system_prompt"], "systemPrompt", [p, d, "sabato"], () => prompts.systemPrompt(p, d, "sabato"), error);
      add(["tools"], "tools", [d, p], () => prompts.tools(d, p), error);
      for (const dropped of [false, true]) add(["opening"], "opening", [p, d, dropped], () => prompts.opening(p, d, dropped), error);
    }
    for (const t of ["", "Fatto.", "x😀".repeat(2000)]) add(["reply_text"], "replyText", [t, p], () => prompts.replyText(t, p), t === "" || error);
    add(["progress_prompt"], "progressPrompt", [p, error ? "" : " leggi ", error ? [] : ["a", "b"]], () => brain.progressPrompt(p, error ? "" : " leggi ", error ? [] : ["a", "b"]), error);
  }
  for (const doubt of ["none", "partial", "two"] as const) {
    for (const [past, phrase, heard] of [[[], "Sì.", "sì."], [["Ada: x"], " Dimmi tutto. ", "Happy minute"], [[], "", ""]] as const) {
      add(["user_turn"], "userTurn", [past, "Ada", phrase, heard, doubt], () => {
        const d = new brain.Dialog();
        d.lines.push(...past);
        return brain.userTurn(d, "Ada", phrase, heard, doubt);
      }, phrase === "");
    }
  }
  const thoughts = [
    ...WEIRD, ...TEXTS.slice(0, 12), '```json\n{"di": "Ci guardo", "affida": " mail ", "chiudi": false}\n```', '{"di":"a"}\n{"di":"b"}', '{"di": "Sì } davvero", "chiudi": true}', '{"di": 3, "affida": null, "chiudi": "true"}',
    "<!-- no spoken answer -->", '{"di":"Ok <!-- x\n --> ok"}', '{"di":"a\\', '{"di":"è \\" }"} coda', "prima {nope} dopo", '{"di":"", "affida":"", "chiudi":false}', '{"di":"a","di":"b"}',
  ];
  for (const t of thoughts) {
    add(["parse"], "parse", [t], () => brain.parse(t), WEIRD.includes(t) || !t.startsWith("{"));
    add(["think_result", "think_options"], "think", ["m1", t === "" ? "" : "low", t, false], async () => {
      let options: unknown;
      const result = await brain.think({ model: "m1", effort: t === "" ? "" : "low", complete: async (_m, o) => ((options = o), { content: t }) as any }, "S", "U");
      return { options, result };
    }, WEIRD.includes(t));
  }
  for (const why of ["provider offline", "è".repeat(400)]) {
    add(["think_result"], "think", ["m", "", why, true], async () => {
      let options: unknown;
      const result = await brain.think({ model: "m", effort: "", complete: async (_m, o) => {
        options = o;
        throw new Error(why);
      } }, "S", "U");
      return { options, result };
    }, true);
  }
  for (const phrase of ["", "  vedi le mail  "]) add(["ack_prompt"], "ackPrompt", [phrase], () => brain.ackPrompt(phrase), phrase === "");
  for (const [key, model] of [["K", "q"], ["", ""]] as const) {
    add(["quick_request"], "quickRequest", [key, model, "s", "u"], async () => {
      let seen: any;
      await brain.quick({ key, model, fetchImpl: (async (url: string, init: any) => ((seen = { url, authorization: init.headers.Authorization, body: JSON.parse(init.body) }), new Response("{}"))) as unknown as typeof fetch }, ["s", "u"]);
      return seen;
    }, key === "");
  }
  const choice = (content: unknown) => JSON.stringify({ choices: [{ message: { content } }] });
  for (const body of [null, "", "nope", "null", "{}", '{"choices":[]}', '{"choices":{}}', '{"choices":[null]}', choice(3), choice(""), choice(" - "), choice("«Un attimo.»"), choice("“”\"Mh\"»"), choice("parola ".repeat(20))]) {
    add(["quick_response", "clean_quick"], "quickResponse", [body], () =>
      brain.quick({ key: "K", model: "q", fetchImpl: (async () => {
        if (body === null) throw new Error("offline");
        return new Response(body);
      }) as unknown as typeof fetch }, ["s", "u"]), true);
  }

  // ─── call-rules.ts, prompts.ts ──────────────────────────────────────────
  for (const d of DIRECTIONS) for (const group of [false, true]) add(["verso_of"], "versoOf", [d, group], () => rules.versoOf(d, group), group);
  for (const x of [-5, -0.5, 0, 0.5, 12.49, 1e9]) add(["ms"], "ms", [x], () => rules.ms(x), x < 0);
  const last = { phrase: " Tu ti sei ripetuto. ", say: "Scusa.", at: 1000 };
  for (const [l, phrase, now] of [[null, "x", 0], [last, "Tu ti sei ripetuto.", 2000], [last, "Tu ti sei ripetuto.", 11_000], [last, "altro", 2000], [last, "", 0]] as const) {
    add(["repeated_question"], "repeatedQuestion", [l, phrase, now, "Jarvis"], () => prompts.repeatedQuestion(l, phrase, now, "Jarvis"), l === null || phrase !== "Tu ti sei ripetuto.");
  }

  // ─── gemini.ts ──────────────────────────────────────────────────────────
  const usage = (a: number, b: number, c: number, d: number) => ({ inAudio: a, inText: b, outAudio: c, outText: d });
  for (const u of [usage(0, 0, 0, 0), usage(1e6, 2, 3, 4), usage(-1, 0.5, 1e12, 0)]) {
    add(["usd"], "usageUsd", [u], () => gemini.usageUsd(u), u.inAudio <= 0);
    add(["add", "to_json"], "addUsage", [u, usage(1, 2, 3, 4)], () => {
      const a = { ...u };
      gemini.addUsage(a, usage(1, 2, 3, 4));
      return a;
    }, u.inAudio < 0);
  }
  const options = { voice: "Algenib", vocabulary: ["Dimmi tutto"], thinkingLevel: "" };
  for (const [model, handle] of [["gemini-live", null], ["x-thinking", "H1"], ["", ""]] as const) {
    add(["setup"], "setup", [model, "sys", [{ functionDeclarations: [] }], handle, options], () => gemini.setup(model, "sys", [{ functionDeclarations: [] }], handle, options), model === "");
  }
  for (const samples of [[], [1, -2, 300]]) add(["audio"], "audio", [enc(samples)], () => gemini.audio(samples), samples.length === 0);
  add(["stream_end"], "streamEnd", [], () => gemini.streamEnd(), true);
  for (const t of ["", "ciao \"è\"\n"]) {
    add(["text"], "text", [t], () => gemini.text(t), t === "");
    add(["note"], "note", [t], () => gemini.note(t), t === "");
    for (const name of ["", gemini.ASK_TOOL]) for (const on of [false, true]) add(["tool_response"], "toolResponse", [t, name, t, on], () => gemini.toolResponse(t, name, t, on), t === "" || name === "");
  }
  const messages = [
    ...WEIRD, '{"setupComplete":null}', '{"goAway":{}}', '{"sessionResumptionUpdate":{"newHandle":"H","resumable":false}}', '{"sessionResumptionUpdate":{"newHandle":""}}', '{"sessionResumptionUpdate":{"newHandle":7}}', '{"sessionResumptionUpdate":{"newHandle":"H2"}}',
    '{"serverContent":[]}', '{"serverContent":{"modelTurn":{"parts":"x"}}}', '{"serverContent":{"modelTurn":{"parts":[null,1,{"inlineData":{"data":3}},{"inlineData":{"data":"%%%"}},{"inlineData":{"data":"AQACAA=="}}]}}}',
    '{"serverContent":{"inputTranscription":{"text":""},"outputTranscription":{"text":"Fa"},"interrupted":true,"generationComplete":true,"turnComplete":"yes"}}',
    '{"toolCall":{"functionCalls":[{"id":"c1","name":"velocita","args":{"valore":1.5}},{"id":3,"args":[]},null]}}',
    '{"usageMetadata":{"promptTokensDetails":[{"modality":"AUDIO","tokenCount":100.7},{"modality":"TEXT","tokenCount":-5},{"tokenCount":"9"},null],"responseTokensDetails":{},"thoughtsTokenCount":10}}',
  ];
  for (const m of messages) {
    add(["parse", "to_json"], "geminiParse", [m], () => {
      const p = gemini.parse(m);
      return { ...p, events: p.events.map((e) => (e.type === "audio" ? { type: "audio", pcm: enc(e.pcm) } : e)) };
    }, true);
  }
  const audioMsg = JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: enc([7, 8]) } }] } } });
  for (const [script, error] of [[['{"setupComplete":{}}', audioMsg, audioMsg, '{"serverContent":{"generationComplete":true}}'], false], [['{"setupComplete":{}}', '{"serverContent":{"turnComplete":true}}'], true], [["garbage", audioMsg], true]] as const) {
    add(["new", "hello", "message"], "sayOnce", ["m", options, "Allora...", script], async () => {
      const sent: unknown[] = [];
      let ws: any;
      const said = gemini.sayOnce({ ...options, key: "K", model: "m", wsFactory: () => (ws = { send: (d: string) => sent.push(JSON.parse(d)), close: () => {} }) }, "Allora...");
      ws.onopen();
      for (const m of script) ws.onmessage({ data: m });
      await new Promise((r) => setImmediate(r));
      ws.onclose();
      const a = await said;
      return { sent, result: a ? enc(a) : null };
    }, error);
  }

  // ─── config.ts, call-memory.ts, fillers.ts, bridge.ts, call.ts ──────────
  const envs: Record<string, string>[] = [
    {},
    { TOPICS_VOICE_BRAIN_MODEL: "0", TOPICS_VOICE_RESUME_MIN: "never", TOPICS_VOICE_VOCABULARY: " , a ,, b " },
    { TOPICS_VOICE_MODEL: "  ", TOPICS_VOICE_BRAIN_MODEL: " m ", TOPICS_VOICE_RESUME_MIN: "-4", TOPICS_VOICE_DEBUG: "true", TOPICS_VOICE_SPEAK_WHILE_THINKING: "1" },
    { TOPICS_VOICE_ORG: "Acme", TOPICS_VOICE_ASSISTANT: "Ada", TOPICS_VOICE_VOCABULARY: "preventivo,Orbita,Orbita", TOPICS_VOICE_RESUME_MIN: "0x10", GEMINI_API_KEY: "g", GROQ_API_KEY: "q" },
  ];
  for (const env of envs) {
    add(["voice_settings"], "voiceSettings", [env], () => config.voiceSettings(env), Object.keys(env).length !== 4);
    add(["call_vocabulary"], "callVocabulary", [env, "Ada"], () => bridge.callVocabulary(config.voiceSettings(env), "Ada"), Object.keys(env).length === 0);
  }
  const zones = ["", "UTC", "Europe/Rome", "europe/rome", "Asia/Kolkata", "America/St_Johns", "Pacific/Chatham", "Australia/Lord_Howe", "Etc/GMT+5", "+05:30", "-0800", "+01", "+24:00", "Mars/Olympus", "Europe/Rome ", "CET", "US/Pacific"];
  const instants = [0, 1_794_675_900_000, Date.UTC(2026, 2, 29, 0, 59, 59), Date.UTC(2026, 2, 29, 1), Date.UTC(2026, 11, 31, 23, 0, 0), -1];
  for (const zone of zones) {
    for (const at of instants) add(["spoken_now"], "spokenNow", [at, zone, deviceTimeZone()], () => config.spokenNow(new Date(at), zone), !["UTC", "Europe/Rome"].includes(zone));
  }
  const memoryOps = [
    ["get", "Ada", 0], ["remember", "Ada", ["Ada: x"], true, 1000], ["get", "Bea", 2000], ["get", "Ada", 91_000], ["get", "Ada", 91_000], ["remember", "Ada", [], true, 0], ["get", "Ada", 1],
    ["remember", "Ada", ["y"], false, 0], ["get", "Ada", 600_001], ["remember", "Ada", ["z"], false, 0], ["get", "Ada", 1, 0], ["remember", "Ada", ["w"], false, 5000], ["get", "Ada", 0],
  ] as any[];
  add(["remember", "previous"], "memory", [memoryOps], () =>
    memoryOps.flatMap(([op, who, a, b, c]) => (op === "remember" ? (memory.rememberCall(who, a, b, c), []) : [memory.previousCall(who, a, b ?? memory.RESUME_WINDOW)])), true);
  for (const [home, v] of [["/h/voice", "Algenib"], ["", ""]] as const) add(["filler_dir"], "fillerDir", [home, v], () => fillers.fillerDir(home, v), v === "");
  for (const s of [new Int16Array(0), new Int16Array(500).fill(400), new Int16Array(500).fill(-32768), Int16Array.from({ length: 10_000 }, (_, i) => (i >= 4000 && i < 5000 ? 3000 : 0))]) {
    add(["trim_silence"], "trimSilence", [enc(s)], () => enc(fillers.trimSilence(s)), s.length === 0 || s[0] === 400);
  }
  const loud = (n: number) => new Int16Array(n).fill(3000);
  const said = [null, loud(72_000), loud(12_000), loud(100), new Int16Array(100), loud(48_000), null];
  const fillerDirs = ["bun", "rust"].map((side) => {
    const d = dir(`fillers-${side}`);
    writeFileSync(join(d, "0.pcm"), pcm.i16ToLe(new Int16Array(4000).fill(7)));
    return d;
  });
  const made = async (d: string, answers: (Int16Array | null)[]) => {
    const asked: string[] = [];
    const notes: string[] = [];
    let ok = true;
    try {
      await fillers.makeFillers(d, async (line) => (asked.push(line), answers[asked.length - 1] ?? null), (l) => notes.push(l));
    } catch {
      ok = false;
    }
    let have: string[] = [];
    try {
      have = fillers.loadFillers(d, null).map(hash);
    } catch {
      /* not a folder */
    }
    return { ok, asked, notes, have };
  };
  add(["make_fillers", "load_fillers"], "makeFillers", [], () => made(fillerDirs[0]!, said), true, () => [fillerDirs[1], said.map((s) => (s ? enc(s) : null))]);
  add(["make_fillers"], "makeFillers", [join(blocked, "x"), []], () => made(join(blocked, "x"), []), true);
  add(["load_fillers"], "loadFillers", [join(root, "nowhere")], () => fillers.loadFillers(join(root, "nowhere"), null), true);
  for (const [reason, recording_] of [["servizio fermo", null], ["", "/x.wav"]] as const) {
    const o = { reason, ours: true, answered: false, talkS: 3, turns: 2, handoffs: 1, usage: usage(1234, 5, 6789, 1), report: recording_, heard: "", recording: recording_, speed: 1.1200000047683716 };
    add(["outcome_message"], "outcomeMessage", [o], () => bridge.outcomeMessage(o), reason === "servizio fermo");
  }
  for (const times of [[1000, 1000, 1010, 1060, 1500, 1500], [5000, 100, 9_000_000, 9_000_010]]) {
    add(["due", "wait", "new"], "clock", [times[0], times], () => {
      const realTimeout = globalThis.setTimeout;
      let next: () => void = () => {};
      let waited = 0;
      let at = times[0]!;
      let ticks = 0;
      globalThis.setTimeout = ((fn: () => void, ms: number) => ((next = fn), (waited = ms), 0)) as any;
      try {
        const results: unknown[] = [];
        const call = { tick: () => void ticks++, done: new Promise(() => {}) } as any;
        let started = false;
        for (const t of times) {
          at = t;
          ticks = 0;
          if (!started) {
            started = true;
            runClock(call, () => at);
          } else next();
          results.push([ticks, waited]);
        }
        return results;
      } finally {
        globalThis.setTimeout = realTimeout;
      }
    }, times[0] === 5000);
  }
  return out;
}
