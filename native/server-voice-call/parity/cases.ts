/**
 * Every plain function of the voice calls with the arguments the Rust side gets;
 * what Bun answered to the same ones is in `../parity.cases.json`. `error` marks
 * a failure case. A case's name carries its position: append, do not insert.
 */
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Case {
  name: string;
  fn: string;
  args: unknown[];
  rustArgs?: () => unknown[];
  error: boolean;
  /** the Rust functions this case goes through */
  of: string[];
  /** takes the temporary folders out of the Rust answer */
  scrub?: (reply: unknown) => unknown;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
/** Samples as base64 of 16-bit little-endian PCM. */
const enc = (s: ArrayLike<number>) => {
  const out = Buffer.alloc(s.length * 2);
  for (let i = 0; i < s.length; i++) out.writeInt16LE(s[i]!, i * 2);
  return b64(out);
};
const tone = (n: number, amp: number, step = 0.2) => Int16Array.from({ length: n }, (_, i) => Math.trunc(Math.sin(i * step) * amp));
const noise = (n: number, amp: number) => {
  let v = 3;
  return Int16Array.from({ length: n }, () => ((v = (Math.imul(v, 1664525) + 1013904223) >>> 0), ((v >>> 16) % (2 * amp + 1)) - amp));
};

const ADA = { name: "Ada", assistant: "Jarvis", org: "", channel: "WhatsApp", agentLabel: "" };
const BOSS = { name: "Bea", assistant: "Friday", org: "Acme", channel: "Telegram", agentLabel: "Claude" };
const EMPTY = { name: "", assistant: "", org: "", channel: "", agentLabel: "" };
const DIRECTIONS = [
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
  const add = (of: string[], fn: string, args: unknown[], error = false, rustArgs?: () => unknown[]) =>
    out.push({ name: `${fn} #${out.length}`, fn, args, error, of, rustArgs });
  const dir = (name: string) => {
    const d = join(root, "cases", name);
    mkdirSync(d, { recursive: true });
    return d;
  };

  // ─── the JavaScript behaviours ──────────────────────────────────────────
  for (const t of TEXTS) {
    const error = t.length === 0 || /[\u{85}\u{feff}]/u.test(t);
    add(["trim"], "jsTrim", [t], error);
    add(["words"], "jsWords", [t], error);
    add(["is_space"], "isSpace", [t], error);
  }
  for (const n of [0, -0.4, 0.5, -0.5, -1.5, 2.5, 0.49999999999999994, 1e20]) add(["round"], "jsRound", [n], true);
  for (const n of [0, 1, 1.125, 1.375, 0.8, 1.6, 1.005, 1.1200000047683716, 9.995, -1.125, 99.999, 1e22, 1e-7]) add(["to_fixed2"], "toFixed2", [n], true);
  for (const n of [null, 0, 1, -1.5, 1e21, 1e-7, 1.1200000047683716, 123456789012]) {
    add(["number"], "jsNumber", [n], n === null);
    add(["num"], "jsNum", [n], n === null);
  }
  for (const v of [{ a: [1, 2.5, 1.0, -0, null, true], b: "è\n\"\u0001</>", c: {} }, [], "x"]) add(["stringify"], "jsStringify", [v], true);
  for (const s of ["", " 10 ", "0", "-3", "1e2", "0x10", "0b11", "Infinity", "-Infinity", "inf", "nan", "ten", "1_000", ".5", "5.", "--1", "0x", "+4"]) add(["parse_number"], "parseNumber", [s], true);
  for (const [s, n] of [["", 3], ["abc", 0], ["abc", 9], ["ab😀cd", 4], ["èèè", 2]] as const) {
    add(["slice_units"], "sliceUnits", [s, n], true);
    add(["take_chars"], "takeChars", [s, n], true);
  }
  for (const s of ["", "AAAB", "AAA", "A", "@@AA AB\n", "-_-_", "+/+/", "AA==AA", "è€"]) add(["decode_base64_lenient"], "base64", [s], true);
  for (const k of ["", "K", "a b&c=d?#/è!'()*~"]) add(["live_url"], "liveUrl", [k], true);

  // ─── audio/pcm.ts ───────────────────────────────────────────────────────
  for (const bytes of [[], [1], [1, 2, 3], [255, 127, 0, 128]]) add(["i16_from_le"], "i16FromLe", [b64(new Uint8Array(bytes))], bytes.length % 2 === 1);
  add(["i16_to_le"], "i16ToLe", [enc([])], true);
  add(["i16_to_le"], "i16ToLe", [enc([1, -1, 32767, -32768])]);
  for (const x of [0, 0.5, -0.5, 1.5, -2.5, 40000, -40000, 1e300]) add(["to_i16"], "toI16", [x], Math.abs(x) > 32767);
  const chunked = (input: Int16Array, sizes: number[]) => {
    const parts: Int16Array[] = [];
    for (let i = 0, k = 0; i < input.length; k++) parts.push(input.slice(i, (i += Math.max(1, sizes[k % sizes.length]!))));
    return parts;
  };
  for (const [parts, error] of [[chunked(tone(24000, 8000, 0.11), [337, 1, 5000]), false], [[new Int16Array(0), new Int16Array([5]), new Int16Array(0)], true], [chunked(noise(9000, 32767), [480]), true]] as const) {
    add(["push", "new"], "resample", [parts.map(enc)], error);
  }
  for (const [parts, error] of [[[640, 640, 640, 100, 960, 2000].map((n) => tone(n, 3000)), false], [[0, 1, 0].map((n) => tone(n, 1)), true]] as const) {
    add(["push"], "frames", [parts.map(enc)], error);
  }
  const playback = [["state"], ["next"], ["push", enc(tone(1060, 100))], ["next"], ["next"], ["state"], ["done"], ["next"], ["next"], ["push", enc([])], ["next"], ["push", enc(tone(10, 5))], ["clear"], ["clear"], ["state"]] as const;
  add(["push", "clear", "is_playing", "queued_ms", "next_frame"], "playback", [playback], true);
  for (const f of [new Int16Array(0), new Int16Array(960), tone(960, 1), tone(960, 32767), noise(960, 300), new Int16Array(3).fill(-32768)]) add(["level_db"], "levelDb", [enc(f)], f.length === 0 || f.every((s) => s === 0));
  const frames = [
    ...[0, 0, 0].map(() => new Int16Array(960)), tone(960, 20000), tone(960, 9000), tone(960, 700), tone(960, 20000), tone(960, 20000), tone(960, 20000), tone(960, 20000),
    ...Array.from({ length: 24 }, () => new Int16Array(960)), ...Array.from({ length: 70 }, () => noise(960, 3000)), tone(960, 25000), new Int16Array(0), tone(17, 30000),
  ];
  const vadOps = [...frames.map((f) => ["push", enc(f)]), ["close"], ["push", enc(tone(960, 20000))]];
  add(["push", "levels_db", "close_gate", "barges", "quiet", "is_open"], "vad", [vadOps], true);

  // ─── audio/natural.ts ───────────────────────────────────────────────────
  for (const v of [null, 0, 0.79, 0.8, 1, 1.12, 1.6, 7, -3, 1e40]) add(["clamp_speed"], "clampSpeed", [v], v === null || v < 0.8 || v > 1.6);
  const voice = tone(8000, 8000, 0.0707);
  for (const rate of [1, 1.005, 1.25, 0.8, 1.6, 1.1200000047683716]) {
    const ops = [...chunked(voice, [777, 5, 2000]).map((p) => ["push", enc(p)]), ["flush"], ["push", enc(voice.slice(0, 100))], ["flush"], ["push", enc(voice)], ["rate", 1], ["push", enc(voice.slice(0, 900))], ["reset"], ["flush"], ["push", enc([])], ["flush"]] as [string, any?][];
    add(["push", "flush", "reset", "new"], "stretch", [rate, ops], true);
  }
  const amb = [[960, false], [960, true], [0, true], [16000, true], [16000, true], [1, false], [960, false]] as const;
  add(["frame"], "ambience", [amb], true);
  for (const [i, a] of TEXTS.entries()) {
    const b = TEXTS[(i * 7 + 3) % TEXTS.length]!;
    const error = a === "" || b === "";
    for (const [x, y] of [[a, b], [a, a], [b, a], ["", a], [a, ""]] as const) {
      add(["heard_wrong"], "heardWrong", [x, y], error || x === "" || y === "");
      add(["echo_of"], "echoOf", [x, y], error || x === "" || y === "");
      add(["readings_differ"], "readingsDiffer", [x, y], error || x === "" || y === "");
    }
    add(["whisper_noise"], "whisperNoise", [a], a === "");
    add(["only_greeting"], "onlyGreeting", [a, ["Ada", "Jarvis"]], a === "");
    add(["only_greeting"], "onlyGreeting", [a, []], true);
    add(["only_listening"], "onlyListening", [a], a === "");
    add(["asks_to_wait"], "asksToWait", [a], a === "");
    add(["spoken_text"], "spokenText", [a], a.includes("<") || a === "");
    add(["collapse_repeats"], "collapseRepeats", [a], a === "");
    add(["ack_fits"], "ackFits", [a, b], a === "" || b === "");
    add(["ack_fits"], "ackFits", [a, "che ne pensi"]);
    add(["names_assistant"], "namesAssistant", [a, "Jarvis"], a === "");
    add(["names_assistant"], "namesAssistant", [a, ""], true);
    add(["names_assistant"], "namesAssistant", [a, "Friday"]);
    add(["asks_to_leave"], "asksToLeave", [a], a === "");
    add(["clean_quick"], "cleanQuick", [a], a === "");
  }
  for (const n of [0, 1, 3, 160_000]) add(["wav_header", "wav16k"], "wavHeader", [n], n === 0);
  add(["wav16k"], "wav16k", [enc([])], true);
  add(["wav16k"], "wav16k", [enc([1, -2, 3])]);

  // ─── audio/record.ts ────────────────────────────────────────────────────
  const recording = [["heard", enc(tone(640, 30000))], ["said", enc(tone(960, 30000))], ["heard", enc(new Int16Array(60_000).fill(7))], ["said", enc(tone(960, 100))], ["said", enc([])]] as const;
  add(["create", "heard", "said", "finish"], "recorder", [recording]);
  const blocked = join(dir("blocked"), "file");
  writeFileSync(blocked, "");
  add(["create"], "recorderCreate", [join(blocked, "c.wav")], true);
  for (const [i, [ok, output, converter]] of ([[false, null, true], [true, null, true], [true, "", true], [true, "aac", true], [false, "half", true], [true, "aac", false]] as const).entries()) {
    const path = join(dir(`compress-${i}-rust`), "c.WAV");
    writeFileSync(path, "x");
    const scrub = (v: unknown, p: string) => JSON.parse(JSON.stringify(v).replaceAll(JSON.stringify(join(p, "..")).slice(1, -1), "<d>"));
    add(["compress"], "compress", [], !ok || !output || !converter, () => [path, ok, output, converter]);
    out.at(-1)!.scrub = (v) => scrub(v, path);
  }
  const old = (d: string) => {
    for (const [name, age] of [["old.m4a", 40], ["fresh.m4a", 1]] as const) {
      writeFileSync(join(d, name), "a");
      const t = 1_800_000_000 - age * 86_400;
      utimesSync(join(d, name), t, t);
    }
    return d;
  };
  const swept = old(dir("sweep-rust"));
  add(["sweep"], "sweep", [], false, () => [swept, 30 * 24 * 3600 * 1000, 1_800_000_000_000]);
  add(["sweep"], "sweep", [join(root, "nowhere"), 0, 0], true);

  // ─── audio/whisper.ts ───────────────────────────────────────────────────
  for (const [key, language, samples] of [["k", null, tone(100, 9)], ["", "en", new Int16Array(0)]] as const) {
    add(["whisper_request"], "whisperRequest", [key, language, enc(samples)], key === "");
  }
  const segments = (s: unknown) => JSON.stringify({ segments: s });
  const replies = [
    null, "", "not json", "{}", "[]", "null", segments("x"), segments([]), segments([null]), segments([7, "a"]), segments([{ text: " Dimmi tutto", no_speech_prob: 0.1, avg_logprob: -0.3 }, { text: "rumore", no_speech_prob: 0.9 }]),
    segments([{ text: "piano", avg_logprob: -1 }, { text: "forte", avg_logprob: -0.99, no_speech_prob: 0.5 }]), segments([{ text: "a", no_speech_prob: "0.9" }, { text: "b", no_speech_prob: null }, { text: 3 }, {}]),
    segments([{ text: "Grazie a tutti." }]), segments([{ text: "  " }]),
  ];
  for (const body of replies) {
    add(["whisper_response"], "whisperResponse", [body], true);
  }

  // ─── brain.ts ───────────────────────────────────────────────────────────
  const lines = [...Array.from({ length: 45 }, (_, i) => ["Ada", `frase ${i}`]), ["Jarvis", "  "], ["", "  x  "]];
  add(["push", "render"], "dialog", [lines], true);
  for (const p of [ADA, BOSS, EMPTY]) {
    const error = p === EMPTY;
    add(["system"], "system", [p, "sabato"], error);
    add(["group_prompt"], "groupPrompt", [p], error);
    add(["group_opening"], "groupOpening", [p], error);
    add(["recorded_notice"], "recordedNotice", [p], error);
    add(["identity"], "identity", [error ? "" : "gemini-live", p], error);
    for (const on of [false, true]) {
      add(["voice_prompt"], "voicePrompt", [p, "sabato", on], error);
      add(["voice_tools"], "voiceTools", [p, on], error);
    }
    for (const d of DIRECTIONS) {
      add(["system_prompt"], "systemPrompt", [p, d, "sabato"], error);
      add(["tools"], "tools", [d, p], error);
      for (const dropped of [false, true]) add(["opening"], "opening", [p, d, dropped], error);
    }
    for (const t of ["", "Fatto.", "x😀".repeat(2000)]) add(["reply_text"], "replyText", [t, p], t === "" || error);
    add(["progress_prompt"], "progressPrompt", [p, error ? "" : " leggi ", error ? [] : ["a", "b"]], error);
  }
  for (const doubt of ["none", "partial", "two"] as const) {
    for (const [past, phrase, heard] of [[[], "Sì.", "sì."], [["Ada: x"], " Dimmi tutto. ", "Happy minute"], [[], "", ""]] as const) {
      add(["user_turn"], "userTurn", [past, "Ada", phrase, heard, doubt], phrase === "");
    }
  }
  const thoughts = [
    ...WEIRD, ...TEXTS.slice(0, 12), '```json\n{"di": "Ci guardo", "affida": " mail ", "chiudi": false}\n```', '{"di":"a"}\n{"di":"b"}', '{"di": "Sì } davvero", "chiudi": true}', '{"di": 3, "affida": null, "chiudi": "true"}',
    "<!-- no spoken answer -->", '{"di":"Ok <!-- x\n --> ok"}', '{"di":"a\\', '{"di":"è \\" }"} coda', "prima {nope} dopo", '{"di":"", "affida":"", "chiudi":false}', '{"di":"a","di":"b"}',
  ];
  for (const t of thoughts) {
    add(["parse"], "parse", [t], WEIRD.includes(t) || !t.startsWith("{"));
    add(["think_result", "think_options"], "think", ["m1", t === "" ? "" : "low", t, false], WEIRD.includes(t));
  }
  for (const why of ["provider offline", "è".repeat(400)]) {
    add(["think_result"], "think", ["m", "", why, true], true);
  }
  for (const phrase of ["", "  vedi le mail  "]) add(["ack_prompt"], "ackPrompt", [phrase], phrase === "");
  for (const [key, model] of [["K", "q"], ["", ""]] as const) {
    add(["quick_request"], "quickRequest", [key, model, "s", "u"], key === "");
  }
  const choice = (content: unknown) => JSON.stringify({ choices: [{ message: { content } }] });
  for (const body of [null, "", "nope", "null", "{}", '{"choices":[]}', '{"choices":{}}', '{"choices":[null]}', choice(3), choice(""), choice(" - "), choice("«Un attimo.»"), choice("“”\"Mh\"»"), choice("parola ".repeat(20))]) {
    add(["quick_response", "clean_quick"], "quickResponse", [body], true);
  }

  // ─── call-rules.ts, prompts.ts ──────────────────────────────────────────
  for (const d of DIRECTIONS) for (const group of [false, true]) add(["verso_of"], "versoOf", [d, group], group);
  for (const x of [-5, -0.5, 0, 0.5, 12.49, 1e9]) add(["ms"], "ms", [x], x < 0);
  const last = { phrase: " Tu ti sei ripetuto. ", say: "Scusa.", at: 1000 };
  for (const [l, phrase, now] of [[null, "x", 0], [last, "Tu ti sei ripetuto.", 2000], [last, "Tu ti sei ripetuto.", 11_000], [last, "altro", 2000], [last, "", 0]] as const) {
    add(["repeated_question"], "repeatedQuestion", [l, phrase, now, "Jarvis"], l === null || phrase !== "Tu ti sei ripetuto.");
  }

  // ─── gemini.ts ──────────────────────────────────────────────────────────
  const usage = (a: number, b: number, c: number, d: number) => ({ inAudio: a, inText: b, outAudio: c, outText: d });
  for (const u of [usage(0, 0, 0, 0), usage(1e6, 2, 3, 4), usage(-1, 0.5, 1e12, 0)]) {
    add(["usd"], "usageUsd", [u], u.inAudio <= 0);
    add(["add", "to_json"], "addUsage", [u, usage(1, 2, 3, 4)], u.inAudio < 0);
  }
  const options = { voice: "Algenib", vocabulary: ["Dimmi tutto"], thinkingLevel: "" };
  for (const [model, handle] of [["gemini-live", null], ["x-thinking", "H1"], ["", ""]] as const) {
    add(["setup"], "setup", [model, "sys", [{ functionDeclarations: [] }], handle, options], model === "");
  }
  for (const samples of [[], [1, -2, 300]]) add(["audio"], "audio", [enc(samples)], samples.length === 0);
  add(["stream_end"], "streamEnd", [], true);
  for (const t of ["", "ciao \"è\"\n"]) {
    add(["text"], "text", [t], t === "");
    add(["note"], "note", [t], t === "");
    for (const name of ["", "chiedi_a_jarvis"]) for (const on of [false, true]) add(["tool_response"], "toolResponse", [t, name, t, on], t === "" || name === "");
  }
  const messages = [
    ...WEIRD, '{"setupComplete":null}', '{"goAway":{}}', '{"sessionResumptionUpdate":{"newHandle":"H","resumable":false}}', '{"sessionResumptionUpdate":{"newHandle":""}}', '{"sessionResumptionUpdate":{"newHandle":7}}', '{"sessionResumptionUpdate":{"newHandle":"H2"}}',
    '{"serverContent":[]}', '{"serverContent":{"modelTurn":{"parts":"x"}}}', '{"serverContent":{"modelTurn":{"parts":[null,1,{"inlineData":{"data":3}},{"inlineData":{"data":"%%%"}},{"inlineData":{"data":"AQACAA=="}}]}}}',
    '{"serverContent":{"inputTranscription":{"text":""},"outputTranscription":{"text":"Fa"},"interrupted":true,"generationComplete":true,"turnComplete":"yes"}}',
    '{"toolCall":{"functionCalls":[{"id":"c1","name":"velocita","args":{"valore":1.5}},{"id":3,"args":[]},null]}}',
    '{"usageMetadata":{"promptTokensDetails":[{"modality":"AUDIO","tokenCount":100.7},{"modality":"TEXT","tokenCount":-5},{"tokenCount":"9"},null],"responseTokensDetails":{},"thoughtsTokenCount":10}}',
  ];
  for (const m of messages) {
    add(["parse", "to_json"], "geminiParse", [m], true);
  }
  const audioMsg = JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: enc([7, 8]) } }] } } });
  for (const [script, error] of [[['{"setupComplete":{}}', audioMsg, audioMsg, '{"serverContent":{"generationComplete":true}}'], false], [['{"setupComplete":{}}', '{"serverContent":{"turnComplete":true}}'], true], [["garbage", audioMsg], true]] as const) {
    add(["new", "hello", "message"], "sayOnce", ["m", options, "Allora...", script], error);
  }

  // ─── config.ts, call-memory.ts, fillers.ts, bridge.ts, call.ts ──────────
  const envs: Record<string, string>[] = [
    {},
    { TOPICS_VOICE_BRAIN_MODEL: "0", TOPICS_VOICE_RESUME_MIN: "never", TOPICS_VOICE_VOCABULARY: " , a ,, b " },
    { TOPICS_VOICE_MODEL: "  ", TOPICS_VOICE_BRAIN_MODEL: " m ", TOPICS_VOICE_RESUME_MIN: "-4", TOPICS_VOICE_DEBUG: "true", TOPICS_VOICE_SPEAK_WHILE_THINKING: "1" },
    { TOPICS_VOICE_ORG: "Acme", TOPICS_VOICE_ASSISTANT: "Ada", TOPICS_VOICE_VOCABULARY: "preventivo,Orbita,Orbita", TOPICS_VOICE_RESUME_MIN: "0x10", GEMINI_API_KEY: "g", GROQ_API_KEY: "q" },
  ];
  for (const env of envs) {
    add(["voice_settings"], "voiceSettings", [env], Object.keys(env).length !== 4);
    add(["call_vocabulary"], "callVocabulary", [env, "Ada"], Object.keys(env).length === 0);
  }
  const zones = ["", "UTC", "Europe/Rome", "europe/rome", "Asia/Kolkata", "America/St_Johns", "Pacific/Chatham", "Australia/Lord_Howe", "Etc/GMT+5", "+05:30", "-0800", "+01", "+24:00", "Mars/Olympus", "Europe/Rome ", "CET", "US/Pacific"];
  const instants = [0, 1_794_675_900_000, Date.UTC(2026, 2, 29, 0, 59, 59), Date.UTC(2026, 2, 29, 1), Date.UTC(2026, 11, 31, 23, 0, 0), -1];
  for (const zone of zones) {
    for (const at of instants) add(["spoken_now"], "spokenNow", [at, zone, "UTC"], !["UTC", "Europe/Rome"].includes(zone));
  }
  const memoryOps = [
    ["get", "Ada", 0], ["remember", "Ada", ["Ada: x"], true, 1000], ["get", "Bea", 2000], ["get", "Ada", 91_000], ["get", "Ada", 91_000], ["remember", "Ada", [], true, 0], ["get", "Ada", 1],
    ["remember", "Ada", ["y"], false, 0], ["get", "Ada", 600_001], ["remember", "Ada", ["z"], false, 0], ["get", "Ada", 1, 0], ["remember", "Ada", ["w"], false, 5000], ["get", "Ada", 0],
  ] as any[];
  add(["remember", "previous"], "memory", [memoryOps], true);
  for (const [home, v] of [["/h/voice", "Algenib"], ["", ""]] as const) add(["filler_dir"], "fillerDir", [home, v], v === "");
  for (const s of [new Int16Array(0), new Int16Array(500).fill(400), new Int16Array(500).fill(-32768), Int16Array.from({ length: 10_000 }, (_, i) => (i >= 4000 && i < 5000 ? 3000 : 0))]) {
    add(["trim_silence"], "trimSilence", [enc(s)], s.length === 0 || s[0] === 400);
  }
  const loud = (n: number) => new Int16Array(n).fill(3000);
  const said = [null, loud(72_000), loud(12_000), loud(100), new Int16Array(100), loud(48_000), null];
  const fillers = dir("fillers-rust");
  writeFileSync(join(fillers, "0.pcm"), Buffer.from(enc(new Int16Array(4000).fill(7)), "base64"));
  add(["make_fillers", "load_fillers"], "makeFillers", [], true, () => [fillers, said.map((s) => (s ? enc(s) : null))]);
  add(["make_fillers"], "makeFillers", [join(blocked, "x"), []], true);
  add(["load_fillers"], "loadFillers", [join(root, "nowhere")], true);
  for (const [reason, recording_] of [["servizio fermo", null], ["", "/x.wav"]] as const) {
    const o = { reason, ours: true, answered: false, talkS: 3, turns: 2, handoffs: 1, usage: usage(1234, 5, 6789, 1), report: recording_, heard: "", recording: recording_, speed: 1.1200000047683716 };
    add(["outcome_message"], "outcomeMessage", [o], reason === "servizio fermo");
  }
  for (const times of [[1000, 1000, 1010, 1060, 1500, 1500], [5000, 100, 9_000_000, 9_000_010]]) {
    add(["due", "wait", "new"], "clock", [times[0], times], times[0] === 5000);
  }
  return out;
}
