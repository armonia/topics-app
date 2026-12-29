/**
 * The Rust relay library against the TypeScript it was translated from: both run
 * here on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-relay/Cargo.toml
 *   bun test ./native/server-relay/parity.test.ts
 *
 * Nothing leaves this machine: the relay is `shared/relay-fake.ts` behind a
 * WebSocket on 127.0.0.1, the tunnel listener is a local `Bun.serve`.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as P from "../../shared/relay-protocol";
import * as H from "../../shared/relay-http";
import * as W from "../../shared/relay-ws";
import * as C from "../../shared/relay-crypto";
import * as I from "../../shared/relay-identita";
import { creaOspiteHttp, creaOspiteWs, creaRelayFinto, SEGRETO_FINTO } from "../../shared/relay-fake";
import { createHostProofSync, creaProxyTubo, creaRelayClient, type ProxyPipeDeps } from "../../server/services/relay-client";
import { leggiInstallationId, leggiRelayConfig, leggiRelaySegreto, leggiRelayUrl } from "../../server/services/relay-config";
import { decodeProperties, encodeProperties } from "../../server/phone-sim/bplist";
import { captureConsole, findInspectorSocket } from "../../server/phone-sim/ios-inspector";
import { BACKEND_NOTES, phoneTest, pickBackend, webkitScript, type PhoneEnv } from "../../server/phone-sim/phone-sim";
import { startDriver } from "./driver";

const driver = startDriver();
const scratch = mkdtempSync(join(tmpdir(), "relay-parity-"));
afterAll(() => {
  driver.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const wire = (d: string | Uint8Array) => (typeof d === "string" ? { t: d } : { b: hex(d) });
const unwire = (d: { t?: string; b?: string }) => (d.t !== undefined ? d.t : unhex(d.b!));
const nul = <T>(v: T | null | undefined) => (v === undefined ? null : v);

/** One question per input, answered by both. */
async function same<T>(fn: string, inputs: T[], bun: (i: T) => unknown, args: (i: T) => Record<string, unknown>) {
  for (const input of inputs) {
    const expected = JSON.parse(JSON.stringify(nul(await bun(input))));
    expect({ input, got: await driver.ask(fn, args(input)) }).toEqual({ input, got: expected });
  }
}

// ── The protocol ────────────────────────────────────────────────────────────

const ENVELOPES: unknown[] = [
  null, 1, "x", [], {}, { t: 3 }, { t: "nope" },
  { t: "hello", v: 1, installationId: "i", token: "k", extra: 1 }, { t: "hello", v: 2, installationId: "i", token: "k" },
  { t: "hello", v: 1, installationId: "", token: "k" },
  { t: "guest-open", v: 1, installationId: "i", shareRef: "r" }, { t: "guest-open", v: 1, installationId: "i" },
  { t: "to-guest", to: "s1", payload: "" }, { t: "to-guest", to: "", payload: "a" }, { t: "to-guest", to: "s", payload: 1 },
  { t: "to-host", payload: "p" }, { t: "to-host" },
  { t: "ready", v: 1 }, { t: "ready", v: 1, sessionId: "s" }, { t: "ready", v: 1, sessionId: 4 }, { t: "ready" },
  { t: "guest-joined", sessionId: "s" }, { t: "guest-joined", sessionId: "s", ruolo: "device" },
  { t: "guest-left", sessionId: "s", ruolo: "admin" }, { t: "guest-left", sessionId: "s", ruolo: null }, { t: "guest-left" },
  { t: "ping", x: 1 }, { t: "pong" },
  { t: "share-refs", refs: ["a", "b", "a"] }, { t: "share-refs", refs: [""] }, { t: "share-refs", refs: ["x".repeat(129)] },
  { t: "share-refs", refs: ["é".repeat(128)] }, { t: "share-refs", refs: Array(501).fill("a") }, { t: "share-refs" },
  { t: "denied", motivo: "expired" }, { t: "denied", motivo: "because" },
];

const FRAMES: unknown[] = [
  null, [], "x", {}, { f: "open" }, { f: "open", s: -1, n: 0, k: "req" }, { f: "open", s: 1.5, n: 0, k: "req" },
  { f: "open", s: 9007199254740992, n: 0, k: "req" }, { f: "open", s: 1, n: 1, k: "req" }, { f: "open", s: 1, n: 0, k: "" },
  { f: "open", s: 1, n: 0, k: "req" }, { f: "open", s: 1, n: 0, k: "req", h: "{}", e: "u", d: "a", fin: true },
  { f: "open", s: 1, n: 0, k: "req", h: null }, { f: "open", s: 1, n: 0, k: "req", fin: false },
  { f: "open", s: 1, n: 0, k: "req", d: "a" }, { f: "open", s: 1, n: 0, k: "req", e: "u" },
  { f: "open", s: 1, n: 0, k: "req", e: "z", d: "a" }, { f: "open", s: 1, n: 0, k: "req", e: "u", d: "x".repeat(P.TUBO_DATI_MAX + 1) },
  { f: "open", s: 1, n: 0, k: "ws", c: true }, { f: "open", s: 1, n: 0, k: "ws", c: true, fin: true },
  { f: "open", s: 1, n: 0, k: "req", m: true },
  { f: "data", s: 1, n: 1, e: "b", d: "AAAA" }, { f: "data", s: 1, n: 0, e: "b", d: "" }, { f: "data", s: 1, n: 1, d: "a" },
  { f: "data", s: 1, n: 1, e: "u", d: "a", fin: true, m: true }, { f: "data", s: 1, n: 1, e: "u", d: "a", m: true },
  { f: "data", s: 1, n: 1, e: "u", d: "a", fin: 1 },
  { f: "reset", s: 2, motivo: "overflow" }, { f: "reset", s: 2, motivo: "x" }, { f: "reset", motivo: "aborted" },
  { f: "credit", s: 2, c: 1 }, { f: "credit", s: 2, c: 0 }, { f: "credit", s: 2, c: 1.5 }, { f: "nope", s: 2 },
];

const PAYLOADS = [
  "", "{", "null", '{"f":"reset","s":1,"motivo":"aborted"}', '{"f":"data","s":1,"n":1,"e":"u","d":"\\\\ud800"}', '{"f":"data","s":1.0,"n":1e0,"e":"u","d":"\\ud83d\\ude42"}',
];

const TEXTS = ["", "a", "abcdef", "àèìòù🙂x", "🙂🙂", "\u0000\n\"\\\u007f\u2028"];

describe("protocol", () => {
  test("envelopes: read, and what the relay may see", async () => {
    await same("readMessage", ENVELOPES, (v) => P.leggiMessaggio(v), (value) => ({ value }));
    await same("envelope", ENVELOPES, (v) => { const m = P.leggiMessaggio(v); return m && P.involucro(m); }, (value) => ({ value }));
  });

  test("frames", async () => {
    await same("readFrame", FRAMES, (v) => P.leggiFrame(v), (value) => ({ value }));
    await same("readFramePayload", PAYLOADS, (p) => { const f = P.leggiFramePayload(p); return f && P.scriviFrame(f); }, (raw) => ({ raw }));
    // The one difference: a Rust string cannot hold a lone surrogate. It reads
    // as what Bun makes of it as soon as the text is encoded to UTF-8.
    const lone = '{"f":"data","s":1,"n":1,"e":"u","d":"\\ud800x"}';
    const bun = P.leggiFramePayload(lone) as { d: string };
    const rust = JSON.parse(await driver.ask<string>("readFramePayload", { raw: lone })) as { d: string };
    expect(rust.d).toBe(new TextDecoder().decode(new TextEncoder().encode(bun.d)));
  });

  test("base64url", async () => {
    await same("toBase64url", ["", "00", "0001", "000102", "fbff", "f".repeat(64)], (h) => P.aBase64url(unhex(h)), (h) => ({ hex: h }));
    await same("fromBase64url", ["", "A", "AA", "AAA", "AAAAA", "-_", "+/", "AB==", "é", "Zm9v"], (s) => { const b = P.daBase64url(s); return b && hex(b); }, (raw) => ({ raw }));
  });

  test("splitting and composing streams", async () => {
    const cases = TEXTS.flatMap((t) => [-3, 0, 1, 2, 3, 5, 1000].map((max) => ({ t, max })));
    await same("splitText", cases, ({ t, max }) => P.dividiTesto(t, max), ({ t, max }) => ({ raw: t, max: Math.max(max, 0) }));
    await same("splitBinary", cases, ({ t, max }) => P.dividiBinario(new TextEncoder().encode(t), max), ({ t, max }) => ({ hex: Buffer.from(t).toString("hex"), max: Math.max(max, 0) }));
    const streams = cases.flatMap(({ t, max }) => [
      { s: 3, k: "req", dati: t as string | Uint8Array | undefined, max: Math.max(max, 1), h: undefined as string | undefined },
      { s: 4, k: "res", dati: new TextEncoder().encode(t), max: Math.max(max, 1), h: "{}" },
    ]).concat({ s: 0, k: "x", dati: undefined, max: 4, h: undefined });
    await same("composeStream", streams, (o) => P.componiStream(o).map(P.scriviFrame), (o) => ({ s: o.s, k: o.k, h: o.h, max: o.max, data: o.dati === undefined ? null : wire(o.dati) }));
    await same("streams", ["host", "guest"] as const, (side) => { const n = P.creaContatoreStream(side); return [n(), n(), n(), P.latoDiStream(7) === "host"]; }, (side) => ({ side, s: 7 }));
    await same("creditFor", [0, 1, 4096], (bytes) => [P.costoMessaggio(bytes), P.scriviFrame(P.ricaricaPer(8, bytes))], (bytes) => ({ s: 8, bytes }));
  });

  test("reassembling: every refusal, and random sequences", async () => {
    const run = (steps: unknown[], maxStream: number, maxByteStream: number) => {
      const r = P.creaRiassemblatore({ latoRemoto: "guest", maxStream, maxByteStream });
      return steps.map((step) => {
        const forget = (step as { forget?: number }).forget;
        if (forget !== undefined) { r.dimentica(forget); return r.apertiOra(); }
        const f = P.leggiFrame(step);
        if (!f) return null;
        const e = r.ricevi(f) as Record<string, unknown>;
        const out = e.dati instanceof Uint8Array ? { ...e, dati: hex(e.dati) } : e;
        return [out, r.apertiOra()];
      });
    };
    // A fixed generator: the same sequences on every run.
    let seed = 12345;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const pick = <T>(a: T[]) => a[rnd(a.length)]!;
    const step = () => {
      const s = pick([1, 1, 3, 3, 5, 7, 2, 4]);
      const n = pick([1, 1, 2, 3]);
      const d = pick(["a", "AAAA", "é🙂", "***", ""]);
      const e = pick(["u", "b"]);
      return pick<unknown>([
        { f: "open", s, n: 0, k: "req" }, { f: "open", s, n: 0, k: "req", e, d }, { f: "open", s, n: 0, k: "req", e, d, fin: true },
        { f: "open", s, n: 0, k: "ws", h: "h", c: true },
        { f: "data", s, n, e, d }, { f: "data", s, n, e, d, fin: true }, { f: "data", s, n, e, d, m: true },
        { f: "reset", s, motivo: "aborted" }, { f: "credit", s, c: 5 }, { forget: s },
      ]);
    };
    for (let round = 0; round < 300; round++) {
      const steps = Array.from({ length: 25 }, step);
      const [maxStream, maxByteStream] = [pick([1, 2, 64]), pick([3, 6, 1000])];
      const got = await driver.ask("reassembler", { remote: "guest", steps, maxStream, maxByteStream });
      expect({ round, got }).toEqual({ round, got: JSON.parse(JSON.stringify(run(steps, maxStream, maxByteStream))) });
    }
  });

  test("the writing end of a channel: window, queue, overflow, close", async () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    for (let round = 0; round < 200; round++) {
      const opts = { s: 2, max: [1, 3, 64][rnd(3)]!, credit: [0, 1, 6, 100][rnd(4)]!, backlog: [4, 12, 1000][rnd(3)]! };
      const steps = Array.from({ length: 20 }, () => {
        const k = rnd(10);
        if (k === 0) return { do: "open", k: "wsok", h: rnd(2) ? "h" : undefined };
        if (k === 1) return { do: "close", reason: "aborted" };
        if (k < 5) return { do: "reload", c: rnd(3) * 5 };
        const t = ["", "ab", "àè🙂", "0123456789"][rnd(4)]!;
        return { do: "send", data: rnd(2) ? { t } : { b: Buffer.from(t).toString("hex") } };
      });
      const out: string[] = [];
      const head = P.creaCapoCanale({ s: opts.s, max: opts.max, credito: opts.credit, arretratoMax: opts.backlog, invia: (f) => out.push(P.scriviFrame(f)) });
      const expected = steps.map((step) => {
        out.length = 0;
        let sent: string | null = null;
        if (step.do === "open") head.apri(step.k!, step.h);
        else if (step.do === "send") sent = head.manda(unwire(step.data!));
        else if (step.do === "reload") head.ricarica(step.c!);
        else head.chiudi("aborted");
        return [sent, [...out], head.creditoOra(), head.inCoda(), head.byteInCoda(), head.scorre(), head.eChiuso()];
      });
      expect({ round, got: await driver.ask("channel", { ...opts, steps }) }).toEqual({ round, got: expected });
    }
  });
});

// ── Heads, headers, local URL ───────────────────────────────────────────────

const HEADER_LISTS: [string, string][][] = [
  [], [["Content-Type", "a"], ["HOST", "x"], ["X-Forwarded-For", "1"], ["content-length", "3"], ["content-encoding", "gzip"]],
  [["bad name", "v"], ["", "v"], ["é", "v"], ["x-ctl", "a\nb"], ["x-tab", "a\tb"], ["x-del", "\u007f"], ["x-long", "v".repeat(8193)], ["x-ok", "é☃"]],
  [["Sec-WebSocket-Key", "k"], ["sec-websocket-protocol", "p"], ["Upgrade", "ws"], ["cookie", "a=1"]],
  Array.from({ length: 120 }, (_, i) => [`x-${i}`, "v"] as [string, string]),
  [["x".repeat(257), "v"], ["x".repeat(256), "v"]],
];

const HEADS: (string | undefined)[] = [
  undefined, "", "{", "null", "[]", "1", "x".repeat(17000), "{}",
  '{"m":"GET","p":"/a"}', '{"m":"get","p":"/a"}', '{"m":"CONNECT","p":"/a"}', '{"m":"GET","p":1}',
  '{"m":"POST","p":"/a","h":[["a","b"]],"ip":"10.0.0.1","x":1}', '{"m":"GET","p":"/a","h":null}', '{"m":"GET","p":"/a","h":[["a"]]}',
  '{"m":"GET","p":"/a","h":[["a",1]]}', '{"m":"GET","p":"/a","ip":"<script>"}', '{"m":"GET","p":"/a","ip":"300.1.1.1"}',
  '{"re":1,"s":200}', '{"re":1,"s":99}', '{"re":-1,"s":200}', '{"re":1.0,"s":101,"sp":"chat"}', '{"re":1,"s":101,"sp":"a b"}', '{"re":1,"s":101,"sp":null}',
  '{"p":"/ws"}', '{"p":"/ws","sp":["a","b"]}', '{"p":"/ws","sp":"a"}', '{"p":"/ws","sp":["a,b"]}', '{"p":"/ws","sp":null}', `{"p":"/ws","sp":${JSON.stringify(Array(17).fill("a"))}}`,
  '{"w":3}', '{"w":-1}', '{"w":"3"}',
];

const PATHS = [
  "/", "/a?b=1&c=%20", "a", "", "//evil.test/x", "/\\evil", "/a b", "/a\u00a0b", "/a\nb", "http://evil.test/", "/..", "/a/%2e%2E/b", "/./x",
  "/é?é=è", "/%zz", "/a#frag", "/?", "/a?", "/'\"`{}<>|^", "/a;b,c@d:e", "/[x]", "/" + "a".repeat(9000),
];

describe("requests and sockets in the pipe", () => {
  test("the header lists", async () => {
    await same("requestHeaders", HEADER_LISTS, (h) => H.intestazioniRichiesta(h), (value) => ({ value }));
    await same("responseHeaders", HEADER_LISTS, (h) => H.intestazioniRisposta(h), (value) => ({ value }));
    await same("upgradeHeaders", HEADER_LISTS, (h) => W.intestazioniUpgrade(h), (value) => ({ value }));
  });

  test("the addresses and the local URL", async () => {
    await same("acceptableIp", ["", "1.2.3.4", "256.1.1.1", "1.2.3", "::1", "::ffff:1.2.3.4", "fe80::1%eth0", "abc", "1.2.3.4.5", "a".repeat(46) + ":"], (v) => H.ipAccettabile(v), (raw) => ({ raw }));
    const cases = PATHS.flatMap((p) => [{ port: 4444, p, tls: false }, { port: 443, p, tls: true }])
      .concat([0, 70000, 80].map((port) => ({ port, p: "/x", tls: false })));
    await same("resolveLocalUrl", cases, ({ port, p, tls }) => H.risolviUrlLocale(port, p, tls)?.toString(), ({ port, p, tls }) => ({ port, raw: p, tls }));
  });

  test("the heads", async () => {
    const text = (read: (r: string | undefined) => unknown) => (r: string | undefined) => { const h = read(r); return h && JSON.stringify(h); };
    const args = (raw: string | undefined) => ({ raw });
    await same("readRequestHead", HEADS, text(H.leggiTestaRichiesta), args);
    await same("readResponseHead", HEADS, text(H.leggiTestaRisposta), args);
    await same("readWsHead", HEADS, text(W.leggiTestaWs), args);
    await same("readWsOpenedHead", HEADS, text(W.leggiTestaWsAperto), args);
    await same("readWsClosedHead", HEADS, text(W.leggiTestaWsChiuso), args);
    const bodies = [undefined, "", "x", '{"c":1000,"r":""}', '{"c":999,"r":""}', '{"c":5000,"r":""}', '{"c":1000.5,"r":""}', '{"c":1001}', `{"c":4000,"r":"${"a".repeat(513)}"}`, new TextEncoder().encode('{"c":3000,"r":"é"}')];
    await same("readWsClose", bodies, text(W.leggiChiusuraWs as never) as never, (b: unknown) => ({ data: b === undefined ? null : wire(b as string) }));
    await same("sendableCode", [999, 1000, 1001, 1005, 1006, 1013, 2999, 3000, 4999, 5000], (c) => W.codiceInviabile(c), (code) => ({ code }));
  });
});

// ── Cipher and identity ─────────────────────────────────────────────────────

describe("envelopes and identity", () => {
  test("seal and open cross the two, and refuse alike", async () => {
    const key = C.nuovaChiave();
    for (const text of ["", "hi", "àè🙂".repeat(1000)]) {
      expect(await C.apri(key, await driver.ask<string>("seal", { key, raw: text }))).toBe(text);
      expect(await driver.ask("open", { key, raw: await C.sigilla(key, text) })).toBe(text);
    }
    const good = await C.sigilla(key, "secret");
    const [, iv, ct] = good.split(".");
    const bad = ["", "a.b", good + ".x", `2.${iv}.${ct}`, `1.${iv!.slice(2)}.${ct}`, `1.${iv}.${ct!.slice(4)}`, `1.${iv}.!!`, `01.${iv}.${ct}`, `0x1.${iv}.${ct}`, `1e0.${iv}.${ct}`, ` 1 .${iv}.${ct}`, `1.${iv} .${ct}=`];
    await same("open", bad, (b) => C.apri(key, b), (raw) => ({ key, raw }));
    await same("open", ["", "short", C.nuovaChiave(), "!!"], (k) => C.apri(k, good), (k) => ({ key: k, raw: good }));
    await expect(C.sigilla("short", "x")).rejects.toThrow();
    expect(await driver.ask("seal", { key: "short", raw: "x" })).toBeNull();
    const fresh = await driver.ask<string>("newKey");
    expect(C.daB64u(fresh).length).toBe(32);
  });

  test("the share link", async () => {
    const cases = ["https://r.test", "https://r.test/base/", "http://r.test:8080/a?q=1#h", "not a url"].flatMap((base) => [{ base, relayId: "id/1 é", ref: "r?#", key: "K-_" }]);
    await same("composeLink", cases, (c) => { try { return C.componiLink(c.base, c.relayId, c.ref, c.key); } catch { return null; } }, (c) => c);
  });

  test("the host proof is accepted across the two", async () => {
    const bunId = await I.createRelayIdentity();
    const rustId = await driver.ask<{ relayId: string; segreto: string }>("createIdentity");
    const now = 1_800_000_000_000;
    for (const id of [bunId, rustId]) {
      const fromRust = await driver.ask<string>("createHostProof", { secret: id.segreto, relayId: id.relayId, now });
      const fromBun = createHostProofSync(id.segreto, id.relayId, now);
      for (const proof of [fromRust, fromBun]) {
        expect(await I.verifyHostProof(proof, id.relayId, now)).toBe(true);
        expect(await driver.ask("verifyHostProof", { raw: proof, relayId: id.relayId, now })).toBe(true);
      }
      // ECDSA signatures are random: everything before the signature is equal.
      expect(fromRust.split(".").slice(0, 2)).toEqual(fromBun.split(".").slice(0, 2));
    }
    const proof = createHostProofSync(bunId.segreto, bunId.relayId, now);
    const [t, pk, sig] = proof.split(".");
    const cases = [
      { raw: proof, relayId: bunId.relayId, now: now + 60_001 }, { raw: proof, relayId: bunId.relayId, now: now - 30_001 },
      { raw: proof, relayId: rustId.relayId, now }, { raw: proof, relayId: "bad id", now }, { raw: "x", relayId: bunId.relayId, now },
      { raw: `0${t}.${pk}.${sig}`, relayId: bunId.relayId, now }, { raw: `${t}.${pk}.${"A".repeat(86)}`, relayId: bunId.relayId, now },
      { raw: `${t}.${"A".repeat(122)}.${sig}`, relayId: bunId.relayId, now },
    ];
    await same("verifyHostProof", cases, (c) => I.verifyHostProof(c.raw, c.relayId, c.now), (c) => c);
    expect(await driver.ask("createHostProof", { secret: "bm90IGEga2V5", relayId: "x", now })).toBeNull();
    expect(() => createHostProofSync("bm90IGEga2V5", "x", now)).toThrow();
    await same("relayIdFromDigest", ["", "00".repeat(32), "ff".repeat(32)], (h) => I.relayIdFromDigest(unhex(h)), (h) => ({ hex: h }));
    await same("hostProofPayload", [{ relayId: "a", now: 0 }, { relayId: "é", now }], (c) => hex(I.hostProofPayload(c.relayId, c.now)), (c) => c);
    await same("encodeHostProof", [{ pk: "", sig: "", now: 1 }, { pk: "fbff", sig: "00", now }], (c) => I.encodeHostProof(c.now, unhex(c.pk), unhex(c.sig)), (c) => c);
  });
});

// ── Configuration files ─────────────────────────────────────────────────────

describe("relay configuration", () => {
  const dirs = (name: string) => {
    const state = mkdtempSync(join(scratch, `${name}-`));
    return { state, secrets: join(state, ".topics-secrets") };
  };
  const bunConfig = (state: string, url?: string) => leggiRelayConfig({ TOPICS_RELAY_URL: url }, state);
  const rustConfig = (d: { state: string; secrets: string }, url?: string) =>
    driver.ask<{ value: { baseUrl: string | null; installationId: string; relayId: string }; warnings: number }>("relayConfig", { ...d, url });
  const listing = (d: { state: string; secrets: string }) => ({
    state: readdirSync(d.state).sort(),
    secrets: existsSync(d.secrets) && statSync(d.secrets).isDirectory() ? readdirSync(d.secrets).map((f) => f.replace(/\d{10,}/, "N")).sort() : null,
  });

  test("the URL setting", async () => {
    const urls = [undefined, "", "  ", "https://r.test", "https://r.test/", "HTTP://R.Test:80/a/", "https://u:p@r.test:444/a/b/?q#f", "ftp://r.test", "ws://r.test", "nonsense", " https://é.test/x \u00a0", "http://[::1]:9/", "https://r.test//"];
    await same("relayUrl", urls, (u) => leggiRelayUrl({ TOPICS_RELAY_URL: u }), (raw) => ({ raw }));
  });

  test("the keys are read and written by both", async () => {
    // Written by Bun, read by Rust.
    const a = dirs("a");
    const written = await bunConfig(a.state, "https://r.test/");
    expect((await rustConfig(a, "https://r.test/")).value).toEqual(written);
    expect((await driver.ask<{ value: string }>("relaySecret", a)).value).toBe(await leggiRelaySegreto(a.state));
    // Written by Rust, read by Bun.
    const b = dirs("b");
    const fromRust = (await rustConfig(b)).value;
    expect(await bunConfig(b.state)).toEqual(fromRust);
    expect(await I.verifyHostProof(createHostProofSync(await leggiRelaySegreto(b.state), fromRust.relayId), fromRust.relayId)).toBe(true);
    expect(listing(b)).toEqual(listing(a));
    expect(fromRust.installationId).toMatch(/^[0-9a-f]{24}$/);
    if (process.platform !== "win32") {
      expect(statSync(b.secrets).mode & 0o777).toBe(0o700);
      for (const f of readdirSync(b.secrets)) expect(statSync(join(b.secrets, f)).mode & 0o777).toBe(0o600);
    }
  });

  test("broken, legacy and unreadable files", async () => {
    const prepare = (kind: string) => {
      const d = dirs(kind);
      if (kind === "corrupt") {
        mkdirSync(d.secrets);
        writeFileSync(join(d.secrets, "relay-identity.json"), "{ nope");
        writeFileSync(join(d.secrets, "installation-id"), "a b\n");
      } else if (kind === "legacy") {
        writeFileSync(join(d.state, "installation-id"), "  legacy-id-0001 \n");
        writeFileSync(join(d.state, "relay-identity.json"), JSON.stringify({ relayId: "legacy-relay", segreto: SEGRETO_FINTO }));
      } else if (kind === "unreadable") {
        mkdirSync(join(d.secrets, "installation-id"), { recursive: true });
        mkdirSync(join(d.secrets, "relay-identity.json"));
      } else if (kind === "not-a-folder") {
        writeFileSync(d.secrets, "file");
      }
      return d;
    };
    for (const kind of ["corrupt", "legacy", "unreadable", "not-a-folder"]) {
      const [bun, rust] = [prepare(kind), prepare(kind)];
      const warn = console.warn;
      let warnings = 0;
      console.warn = () => { warnings += 1; };
      const expected = await bunConfig(bun.state).finally(() => { console.warn = warn; });
      const got = await rustConfig(rust);
      if (kind === "legacy") expect(got.value).toEqual(expected);
      expect(got.value.installationId.length).toBe(expected.installationId.length);
      expect({ kind, warnings: got.warnings, files: listing(rust) }).toEqual({ kind, warnings, files: listing(bun) });
    }
    const c = dirs("id");
    expect((await driver.ask<{ value: string }>("installationId", c)).value).toBe(leggiInstallationId(c.state));
  });
});

// ── The proxy, against a scripted local side ────────────────────────────────

type Step = Record<string, unknown> & { do: string };

/** `creaProxyTubo` with a fake `fetch` and fake sockets, journalling what the Rust driver journals. */
async function bunScenario(options: Record<string, unknown>, steps: Step[]) {
  const journal: unknown[] = [];
  let nextId = 1;
  interface Req { resolve(r: Response): void; reject(e: Error): void; body?: ReadableStreamDefaultController<Uint8Array> }
  const requests = new Map<number, Req>();
  const sockets = new Map<number, Record<string, any>>();
  const fetchLocale = ((url: URL, init: RequestInit) => {
    const id = nextId++;
    const headers = new Headers(init.headers);
    const body = init.body === undefined ? null : hex(typeof init.body === "string" ? new TextEncoder().encode(init.body) : (init.body as Uint8Array));
    journal.push(["fetch", id, init.method, url.toString(), [...headers], body]);
    return new Promise<Response>((resolve, reject) => {
      const req: Req = { resolve, reject };
      requests.set(id, req);
      init.signal!.addEventListener("abort", () => {
        journal.push(["cancel", id]);
        req.body?.error(new Error("aborted"));
        reject(new Error("aborted"));
      });
    });
  }) as never;
  const apriSocketLocale = ((url: string, o: { intestazioni: [string, string][]; protocolli: string[] }) => {
    const id = nextId++;
    journal.push(["socket", id, url, Object.entries(Object.fromEntries(o.intestazioni)), o.protocolli]);
    if (options.socketThrows) throw new Error("no socket");
    const s: Record<string, any> = {
      readyState: 0, protocol: "",
      send: (d: string | Uint8Array) => journal.push(["ws-send", id, wire(d)]),
      close: (c?: number, r?: string) => journal.push(["ws-close", id, c === undefined ? null : [c, r]]),
    };
    sockets.set(id, s);
    return s;
  }) as never;
  const proxy = creaProxyTubo({
    portaTunnel: null, ...options,
    invia: (sid, payload) => journal.push(["frame", sid, payload]),
    fetchLocale, apriSocketLocale,
    ...(options.max !== undefined ? { max: options.max as number } : {}),
  } as ProxyPipeDeps);
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
  for (const step of steps) {
    const sid = step.sid as string;
    const id = step.id as number;
    const s = sockets.get(id);
    switch (step.do) {
      case "joined": proxy.ospiteEntrato(sid, step.role as never); break;
      case "left": proxy.ospiteUscito(sid); break;
      case "closeAll": proxy.chiudiTutto(); break;
      case "frame": { const f = P.leggiFrame(step.frame); if (f) proxy.riceviFrame(sid, f); break; }
      case "head": {
        const req = requests.get(id);
        const pairs = step.headers as [string, string][];
        req?.resolve({
          status: step.status as number,
          headers: Object.assign(new Headers(pairs), {}),
          body: new ReadableStream<Uint8Array>({ start: (c) => { req.body = c; } }),
        } as Response);
        break;
      }
      case "chunk": try { requests.get(id)?.body?.enqueue(unhex(step.hex as string)); } catch { /* cancelled */ } break;
      case "end": try { requests.get(id)?.body?.close(); } catch { /* cancelled */ } break;
      case "fail": {
        const req = requests.get(id);
        if (req?.body) { try { req.body.error(new Error("broken")); } catch { /* cancelled */ } } else req?.reject(new Error("unreachable"));
        break;
      }
      case "wsopen": if (s) { s.readyState = 1; s.protocol = step.protocol ?? ""; s.onopen?.(); } break;
      case "wsmsg": if (s) { const d = unwire(step.data as never); s.onmessage?.({ data: typeof d === "string" ? d : d.buffer }); } break;
      case "wserror": if (s) { s.readyState = 3; s.onerror?.(); s.onclose?.({ code: 1006, reason: "" }); } break;
      case "wsclose": if (s) { s.readyState = 3; s.onclose?.({ code: step.code, reason: step.reason }); } break;
      case "state": journal.push(["state", proxy.sessioniAperte(), proxy.__inVolo(sid), proxy.__socket(sid), proxy.__ruolo(sid)]); break;
    }
    await settle();
  }
  return journal;
}

/** Guest side helpers to write scripts. */
const frame = (f: unknown, sid = "s1"): Step => ({ do: "frame", sid, frame: f });
const head = (o: unknown) => JSON.stringify(o);
const request = (s: number, h: unknown, extra: Record<string, unknown> = { fin: true }, sid = "s1") =>
  frame({ f: "open", s, n: 0, k: "req", h: head(h), ...extra }, sid);
const channel = (s: number, h: unknown = { p: "/ws" }, sid = "s1") => frame({ f: "open", s, n: 0, k: "ws", h: head(h), c: true }, sid);
const message = (s: number, n: number, d: string, e = "u") => frame({ f: "data", s, n, e, d, m: true });
const state = (sid = "s1"): Step => ({ do: "state", sid });
const bytes = (t: string) => Buffer.from(t).toString("hex");
const closeStream = (s: number, w: number, c: unknown) =>
  frame({ f: "open", s, n: 0, k: "wsc", h: head({ w }), e: "u", d: JSON.stringify(c), fin: true });
const RESPONSE_HEADERS: [string, string][] = [["content-encoding", "gzip"], ["content-type", "a/b"], ["x-a", "1, 2"], ["set-cookie", "a=1"], ["set-cookie", "b=2"]];

const SCENARIOS: Record<string, { options?: Record<string, unknown>; steps: Step[] }> = {
  "a request, its body in pieces": {
    options: { portaTunnel: 4000, max: 4 },
    steps: [
      { do: "joined", sid: "s1", role: "guest" },
      request(1, { m: "GET", p: "/api/x?y=1", ip: "9.9.9.9", h: [["X-B", " v "], ["x-b", "w"], ["cookie", "a=1"], ["cookie", "b=2"], ["host", "evil"], ["x-real-ip", "6.6.6.6"]] }),
      state(), { do: "head", id: 1, status: 201, headers: RESPONSE_HEADERS }, { do: "chunk", id: 1, hex: bytes("hello world") },
      { do: "chunk", id: 1, hex: "" }, { do: "chunk", id: 1, hex: bytes("!") }, { do: "end", id: 1 }, state(),
      request(3, { m: "HEAD", p: "/h" }, { e: "u", d: "ignored", fin: true }), { do: "head", id: 2, status: 204, headers: [] }, { do: "end", id: 2 },
    ],
  },
  "bodies: text, binary, split, empty": {
    options: { portaTunnel: 4000 },
    steps: [
      request(1, { m: "POST", p: "/t" }, { e: "u", d: "à", fin: true }),
      request(3, { m: "PUT", p: "/b", h: [["content-type", "x/y"]] }, { e: "b", d: "AAEC", fin: true }),
      request(5, { m: "POST", p: "/s" }, { e: "u", d: "one " }), frame({ f: "data", s: 5, n: 1, e: "u", d: "two", fin: true }),
      request(7, { m: "DELETE", p: "/e" }),
    ],
  },
  "refusals before anything local": {
    options: { portaTunnel: 4000, max: 8 },
    steps: [
      request(1, { m: "TRACE", p: "/" }), request(3, { m: "GET", p: "//evil" }), request(5, { m: "GET", p: "/", h: [["x-a", "☃"]] }),
      frame({ f: "open", s: 7, n: 0, k: "other", fin: true }), frame({ f: "open", s: 9, n: 0, k: "other" }),
      frame({ f: "open", s: 11, n: 0, k: "other", c: true }), frame({ f: "open", s: 13, n: 0, k: "req", c: true }),
      frame({ f: "data", s: 99, n: 1, e: "u", d: "x" }), frame({ f: "open", s: 2, n: 0, k: "req" }), frame({ f: "credit", s: 4, c: 1 }), state(),
    ],
  },
  "not configured": {
    steps: [request(1, { m: "GET", p: "/" }), channel(3), state()],
  },
  "failures of the listener": {
    options: { portaTunnel: 4000, max: 1000 },
    steps: [
      request(1, { m: "GET", p: "/a" }), { do: "fail", id: 1 },
      request(3, { m: "GET", p: "/b" }), { do: "head", id: 2, status: 200, headers: [] }, { do: "fail", id: 2 },
      request(5, { m: "GET", p: "/c" }), { do: "head", id: 3, status: 200, headers: [] }, { do: "chunk", id: 3, hex: "0102" }, { do: "chunk", id: 3, hex: "03" }, { do: "fail", id: 3 }, state(),
    ],
  },
  "the guest gives up": {
    options: { portaTunnel: 4000, maxInVolo: 3 },
    steps: [
      request(1, { m: "GET", p: "/a" }), request(3, { m: "GET", p: "/b" }), request(5, { m: "GET", p: "/c" }), request(7, { m: "GET", p: "/d" }), state(),
      frame({ f: "reset", s: 1, motivo: "aborted" }), { do: "head", id: 2, status: 200, headers: [] }, { do: "chunk", id: 2, hex: "01" },
      frame({ f: "reset", s: 3, motivo: "aborted" }), { do: "head", id: 3, status: 200, headers: [] }, { do: "chunk", id: 3, hex: "01" }, { do: "chunk", id: 3, hex: "02" },
      frame({ f: "data", s: 5, n: 9, e: "u", d: "x" }), state(),
      request(9, { m: "GET", p: "/e" }), request(11, { m: "GET", p: "/f" }), { do: "left", sid: "s1" }, { do: "head", id: 4, status: 200, headers: [] }, state(),
    ],
  },
  "sessions: ceiling, reserve, unknown, reuse": {
    options: { portaTunnel: 4000, maxSessioni: 3, riservaDevice: 1 },
    steps: [
      { do: "joined", sid: "a", role: "guest" }, { do: "joined", sid: "b", role: "guest" }, { do: "joined", sid: "c", role: "guest" },
      state("c"), request(1, { m: "GET", p: "/" }, { fin: true }, "c"), { do: "joined", sid: "d", role: "device" }, state("d"),
      { do: "joined", sid: "e", role: "device" }, state("e"), request(1, { m: "GET", p: "/a" }, { fin: true }, "a"),
      { do: "joined", sid: "a", role: "guest" }, state("a"), { do: "head", id: 1, status: 200, headers: [] }, { do: "closeAll" }, state("a"),
      request(1, { m: "GET", p: "/z" }, { fin: true }, "z"), state("z"),
    ],
  },
  "a socket, both ways": {
    options: { portaTunnel: 4000, max: 4 },
    steps: [
      channel(1, { p: "/ws?x=1", sp: ["a", "b"], h: [["cookie", "1"], ["cookie", "2"], ["sec-websocket-key", "k"], ["origin", "o"]] }),
      message(1, 1, "early"), state(), { do: "wsopen", id: 1, protocol: "b" }, message(1, 2, "late"),
      { do: "wsmsg", id: 1, data: { t: "from the server" } }, { do: "wsmsg", id: 1, data: { b: "00ff" } }, { do: "wsmsg", id: 1, data: { t: "" } },
      frame({ f: "data", s: 1, n: 3, e: "u", d: "half" }), message(1, 4, "rest"), message(1, 5, "AAEC", "b"),
      { do: "wsclose", id: 1, code: 4000, reason: "r".repeat(600) }, state(), message(1, 6, "too late"),
    ],
  },
  "sockets that never open": {
    options: { portaTunnel: 4000, maxSocket: 2 },
    steps: [
      channel(1, { p: "//evil" }), channel(3, { x: 1 }), channel(5), { do: "wserror", id: 2 }, channel(7), { do: "wsclose", id: 3, code: 1006, reason: "" },
      channel(9), channel(11), channel(13), state(), message(9, 1, "x"), frame({ f: "reset", s: 9, motivo: "aborted" }), state(),
    ],
  },
  "a socket constructor that throws": { options: { portaTunnel: 4000, socketThrows: true }, steps: [channel(1), state()] },
  "the guest closes": {
    options: { portaTunnel: 4000 },
    steps: [
      channel(1), { do: "wsopen", id: 1 }, closeStream(3, 1, { c: 4001, r: "bye" }), state(),
      channel(5), closeStream(7, 5, { c: 1006, r: "" }), { do: "wsmsg", id: 2, data: { t: "x" } }, { do: "wsopen", id: 2 }, state(),
      channel(9), closeStream(11, 9, { c: 3000, r: "" }), { do: "left", sid: "s1" },
      channel(13), closeStream(15, 13, { c: 3000, r: "" }), { do: "wserror", id: 4 },
      closeStream(17, 99, { c: 3000, r: "" }), closeStream(19, 1, { c: 1, r: "" }), frame({ f: "open", s: 21, n: 0, k: "wsc", e: "u", d: "{}", fin: true }),
    ],
  },
  "backpressure": {
    options: { portaTunnel: 4000, credito: 6, arretratoMax: 10, max: 100 },
    steps: [
      channel(1), { do: "wsopen", id: 1 }, { do: "wsmsg", id: 1, data: { t: "12345678" } }, { do: "wsmsg", id: 1, data: { t: "abcd" } },
      frame({ f: "credit", s: 0, c: 9 }), { do: "wsmsg", id: 1, data: { t: "abcdefgh" } }, frame({ f: "credit", s: 0, c: 1 }),
      frame({ f: "credit", s: 40, c: 1 }), { do: "wsmsg", id: 1, data: { t: "0123456789a" } }, state(),
    ],
  },
};

describe("the proxy of the pipe", () => {
  for (const [name, { options = {}, steps }] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      const expected = await bunScenario(options, steps);
      if (process.env.DUMP === name) console.log(expected.map((e) => JSON.stringify(e)).join("\n"), "\n----\n", ((await driver.ask("proxy", { options, steps })) as unknown[]).map((e) => JSON.stringify(e)).join("\n"));
      expect(await driver.ask("proxy", { options, steps })).toEqual(JSON.parse(JSON.stringify(expected)));
      expect(expected.length).toBeGreaterThan(0);
    });
  }
});

// ── The whole client, against the fake relay and a local listener ───────────

async function until(cond: () => unknown, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${cond}`);
}

/** `shared/relay-fake.ts` behind a real WebSocket, checking the host proof as the Worker does. */
function relayServer() {
  const relay = creaRelayFinto();
  const machine: Array<Record<string, unknown>> = [];
  let current: import("bun").ServerWebSocket<any> | null = null;
  let attached = 0;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const relayId = decodeURIComponent(new URL(req.url).pathname.replace("/agent/", ""));
      if (!(await I.verifyHostProof(req.headers.get(I.HOST_PROOF_HEADER), relayId))) return new Response("no", { status: 401 });
      return srv.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      open(ws) {
        current = ws;
        (ws.data as any).link = relay.collegaMacchina((m) => ws.send(JSON.stringify(m)));
      },
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t !== "to-guest") machine.push(m);
        if (m.t === "hello") attached += 1;
        (ws.data as any).link.ricevi(m);
      },
      close(ws) { (ws.data as any).link.scollega(); },
    },
  });
  return { relay, machine, url: `http://127.0.0.1:${server.port}`, attached: () => attached, drop: () => current?.close(), stop: () => server.stop(true) };
}

const BIG = "0123456789".repeat(60_000);

function listener(tls?: { key: string; cert: string }) {
  const events: unknown[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", ...(tls ? { tls } : {}),
    async fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname.startsWith("/ws")) {
        if (u.pathname === "/ws/refused") return new Response("no", { status: 404 });
        const seen = { cookie: req.headers.get("cookie"), xa: req.headers.get("x-a") };
        return srv.upgrade(req, { data: seen }) ? undefined : new Response("no", { status: 400 });
      }
      switch (u.pathname) {
        case "/echo": {
          const body = new Uint8Array(await req.arrayBuffer());
          const headers = [...req.headers].filter(([n]) => !["host", "user-agent", "accept", "accept-encoding", "connection"].includes(n)).sort();
          return Response.json({ m: req.method, p: u.pathname + u.search, headers, body: hex(body) }, { status: 202 });
        }
        case "/cookies": {
          const h = new Headers([["x-b", "2"], ["x-a", "1"], ["x-a", "3"]]);
          h.append("set-cookie", "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
          h.append("set-cookie", "b=2");
          return new Response("ok", { headers: h });
        }
        case "/gzip": return new Response(Bun.gzipSync(Buffer.from(BIG)), { headers: { "content-encoding": "gzip" } });
        case "/redirect": return new Response(null, { status: 302, headers: { location: "/echo" } });
        case "/big": return new Response(BIG);
        case "/broken": return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode("part")); await Bun.sleep(50); c.error(new Error("broken")); } }));
        case "/forever": events.push("forever"); return new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode("first")); req.signal.addEventListener("abort", () => events.push("aborted")); },
          cancel() { events.push("aborted"); },
        }));
        default: return new Response("nothing", { status: 404 });
      }
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      open(ws) { events.push(["open", ws.data]); },
      message(ws, m) {
        if (m === "close") ws.close(4002, "server says bye");
        else if (m === "plain") ws.close();
        else if (m === "die") ws.terminate();
        else ws.send(m);
      },
      close(_ws, code, reason) { events.push(["closed", code, reason]); },
    },
  });
  return { port: server.port!, events, stop: () => server.stop(true) };
}

const digest = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex").slice(0, 16);

interface Running {
  connected(): Promise<boolean>;
  sessions(): Promise<number>;
  stop(): Promise<void>;
  opened(): Promise<string[]>;
}

const KEY = C.nuovaChiave();
const LINKS = {
  good: { key: KEY, resourceType: "task", resourceId: "t1", expiresAt: 4_000_000_000_000, revokedAt: null },
  expired: { key: KEY, resourceType: "task", resourceId: "t2", expiresAt: 1, revokedAt: null },
  revoked: { key: KEY, resourceType: "topic", resourceId: "t3", expiresAt: 4_000_000_000_000, revokedAt: 5 },
} as const;

type Start = (o: { baseUrl: string; relayId: string; secret: string; port: number; tls?: boolean }) => Promise<Running>;

const startBun: Start = async (o) => {
  const opened: string[] = [];
  const c = creaRelayClient({
    baseUrl: o.baseUrl, relayId: o.relayId, segreto: o.secret, portaTunnel: o.port, tunnelTls: o.tls ?? false,
    ...(o.tls ? { fetchLocale: ((u: URL, init?: RequestInit) => fetch(u, { ...init, tls: { rejectUnauthorized: false } } as never)) as never } : {}),
    trovaLink: (ref) => (ref in LINKS ? { ref, ...LINKS[ref as keyof typeof LINKS] } : null),
    serviRisorsa: async (l) => ({ status: 200, body: { id: l.resourceId } }),
    segnaApertura: (ref) => opened.push(ref),
    listActiveShareRefs: () => ["good"],
  });
  c.avvia();
  return { connected: async () => c.collegato(), sessions: async () => c.__sessioni(), stop: async () => c.ferma(), opened: async () => opened };
};

const startRust: Start = async (o) => {
  const started = await driver.ask("clientStart", {
    baseUrl: o.baseUrl, relayId: o.relayId, secret: o.secret, links: LINKS, refs: ["good"],
    options: { portaTunnel: o.port, tunnelTls: o.tls ?? false },
  });
  expect(started).toBe(true);
  const status = () => driver.ask<{ connected: boolean; sessions: number; opened: string[] }>("clientStatus", { sid: "s1" });
  return {
    connected: async () => (await status()).connected,
    sessions: async () => (await status()).sessions,
    opened: async () => (await status()).opened,
    stop: async () => void (await driver.ask("clientStop")),
  };
};

/** Everything a guest can see, plus what the listener saw. Run once per client. */
async function session(start: Start) {
  const identity = await I.createRelayIdentity();
  const relay = relayServer();
  const local = listener();
  const client = await start({ baseUrl: relay.url, relayId: identity.relayId, secret: identity.segreto, port: local.port });
  const seen: Record<string, unknown> = {};
  await until(() => client.connected());
  await until(() => relay.machine.some((m) => m.t === "share-refs"));
  seen.hello = relay.machine.slice(0, 2).map((m) => ({ ...m, installationId: undefined, token: undefined, isId: m.installationId === identity.relayId && m.token === identity.relayId }));

  const guest = () => {
    const http = creaOspiteHttp({ invia: (p) => end.ricevi({ t: "to-host", payload: p }) });
    const sockets = creaOspiteWs({ invia: (p) => end.ricevi({ t: "to-host", payload: p }) });
    const raw: string[] = [];
    const end = relay.relay.collegaOspite((m) => {
      if (m.t !== "to-guest") return;
      raw.push(m.payload);
      const f = P.leggiFramePayload(m.payload);
      if (!f) return;
      // The HTTP and socket helpers share the numbers of one machine: each takes its own lanes.
      if (f.s in lanes) lanes[f.s]!(m.payload);
      else if (f.f === "open" && f.k === "res") (lanes[f.s] = (p) => http.ricevi(p))(m.payload);
      else if (f.f === "open") (lanes[f.s] = (p) => sockets.ricevi(p))(m.payload);
      else { http.ricevi(m.payload); sockets.ricevi(m.payload); }
    });
    const lanes: Record<number, (p: string) => void> = {};
    end.ricevi({ t: "guest-open", v: 1, installationId: identity.relayId, shareRef: "good" });
    return { http, sockets, raw, end };
  };

  const ask = async (m: string, p: string, extra: { h?: [string, string][]; corpo?: string | Uint8Array } = {}) => {
    const g = guest();
    const r = await g.http.chiedi(m, p, extra).risposta;
    g.end.scollega();
    if (!r) return null;
    const headers = r.intestazioni.filter(([n]) => n !== "date");
    return { status: r.stato, headers, body: r.corpo.length > 2000 ? digest(r.corpo) : r.testo() };
  };

  seen.get = await ask("GET", "/echo?a=1&b=%20", { h: [["x-a", "1"], ["X-A", "2"], ["cookie", "c=1"], ["cookie", "d=2"], ["x-forwarded-for", "6.6.6.6"]] });
  seen.postText = await ask("POST", "/echo", { corpo: "àè🙂" });
  seen.postBytes = await ask("POST", "/echo", { corpo: new Uint8Array(200_000).fill(7), h: [["content-type", "x/y"]] });
  seen.postEmpty = await ask("POST", "/echo");
  seen.deleteEmpty = await ask("DELETE", "/echo");
  seen.head = await ask("HEAD", "/big");
  seen.missing = await ask("GET", "/nothing");
  seen.cookies = await ask("GET", "/cookies");
  seen.gzip = await ask("GET", "/gzip");
  seen.redirect = await ask("GET", "/redirect");
  seen.big = await ask("GET", "/big");
  seen.broken = await ask("GET", "/broken");
  seen.badPath = await ask("GET", "//evil.test/");
  seen.latin = await ask("GET", "/echo", { h: [["x-a", "é"]] });
  seen.snow = await ask("GET", "/echo", { h: [["x-a", "☃"]] });

  { // Giving up stops the body of the listener.
    const g = guest();
    const { s } = g.http.chiedi("GET", "/forever");
    await until(() => local.events.includes("forever"));
    await Bun.sleep(100);
    g.http.annulla(s);
    await until(() => local.events.includes("aborted"));
    seen.aborted = true;
    g.end.scollega();
  }

  const socket = async (p: string, script: (s: ReturnType<ReturnType<typeof creaOspiteWs>["apri"]>, got: unknown[]) => Promise<void> | void, sp?: string[]) => {
    const g = guest();
    const got: unknown[] = [];
    const before = local.events.length;
    const s = g.sockets.apri(p, {
      ...(sp ? { sp } : {}), h: [["cookie", "a=1"], ["cookie", "b=2"], ["x-a", "z"]],
      suAperto: (chosen) => got.push(["open", chosen ?? null]),
      suMessaggio: (d) => got.push(typeof d === "string" ? ["text", d.length > 100 ? digest(d) : d] : ["bytes", d.length > 100 ? digest(d) : hex(d)]),
      suChiuso: (c, r, status) => got.push(["closed", c, r, status ?? null]),
    });
    await script(s, got);
    await Bun.sleep(100);
    g.end.scollega();
    await until(async () => (await client.sessions()) === 0);
    await Bun.sleep(50);
    return { guest: got, listener: local.events.slice(before) };
  };
  const has = (got: unknown[], kind: string, n = 1) => until(() => got.filter((e) => (e as unknown[])[0] === kind).length >= n);

  seen.wsEcho = await socket("/ws", async (s, got) => {
    s.manda("before open");
    await has(got, "open");
    s.manda(new Uint8Array([0, 1, 255]));
    s.manda("x".repeat(700_000));
    s.manda(new Uint8Array(1_500_000).fill(3));
    s.manda("");
    await has(got, "text", 3);
    await has(got, "bytes", 2);
    s.chiudi(4001, "guest bye");
  }, ["chat", "other"]);
  seen.wsServerCloses = await socket("/ws", async (s, got) => { await has(got, "open"); s.manda("close"); await has(got, "closed"); });
  seen.wsServerPlain = await socket("/ws", async (s, got) => { await has(got, "open"); s.manda("plain"); await has(got, "closed"); });
  seen.wsServerDies = await socket("/ws", async (s, got) => { await has(got, "open"); s.manda("die"); await has(got, "closed"); });
  seen.wsReserved = await socket("/ws", async (s, got) => { await has(got, "open"); s.chiudi(1001, "reserved"); });
  seen.wsLongReason = await socket("/ws", async (s, got) => { await has(got, "open"); s.chiudi(3000, "é".repeat(100)); });
  seen.wsRefused = await socket("/ws/refused", async (_s, got) => { await has(got, "closed"); });
  seen.wsBadPath = await socket("//evil", async (_s, got) => { await has(got, "closed"); });

  const link = async (ref: string, inner: unknown, key: string = KEY) => {
    const g = guest();
    g.end.ricevi({ t: "to-host", payload: JSON.stringify({ ref, b: await C.sigilla(key, JSON.stringify(inner)) }) });
    await until(() => g.raw.length > 0);
    g.end.scollega();
    const payload = g.raw[0]!;
    return payload.startsWith("{") ? { plain: JSON.parse(payload) } : { sealed: JSON.parse((await C.apri(KEY, payload))!) };
  };
  seen.links = [
    await link("good", { t: "fetch" }), await link("good", { t: "other" }), await link("good", { t: "fetch" }, C.nuovaChiave()),
    await link("expired", { t: "fetch" }), await link("revoked", { t: "fetch" }), await link("unknown", { t: "fetch" }),
  ];
  seen.opened = await client.opened();

  // The relay drops the thread: the client comes back and serves again.
  const dropped = Date.now();
  relay.drop();
  await until(async () => !(await client.connected()));
  await until(() => client.connected());
  seen.reconnected = { attached: relay.attached(), waitedASecond: Date.now() - dropped >= 950 };
  await until(() => relay.machine.filter((m) => m.t === "share-refs").length >= 2);
  seen.after = await ask("GET", "/echo?after=1");

  await client.stop();
  await until(() => relay.relay.macchineCollegate() === 0);
  await Bun.sleep(1300);
  seen.stopped = { connected: await client.connected(), attached: relay.attached() };
  local.stop();
  relay.stop();
  return seen;
}

describe("the client against the fake relay", () => {
  test("requests, sockets, share links, reconnection and stop look the same", async () => {
    const bun = await session(startBun);
    const rust = await session(startRust);
    for (const key of Object.keys(bun)) expect({ [key]: rust[key] }).toEqual({ [key]: bun[key] });
    expect(Object.keys(rust)).toEqual(Object.keys(bun));
  }, 90_000);

  test("a tunnel listener with a self signed certificate: requests pass, sockets do not (Bun defect)", async () => {
    const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=localhost"], { cwd: scratch });
    if (made.exitCode !== 0) return console.warn("openssl not available: TLS case not run");
    const tls = { key: readFileSync(join(scratch, "k.pem"), "utf8"), cert: readFileSync(join(scratch, "c.pem"), "utf8") };
    const run = async (start: Start) => {
      const identity = await I.createRelayIdentity();
      const relay = relayServer();
      const local = listener(tls);
      const client = await start({ baseUrl: relay.url, relayId: identity.relayId, secret: identity.segreto, port: local.port, tls: true });
      await until(() => client.connected());
      const http = creaOspiteHttp({ invia: (p) => end.ricevi({ t: "to-host", payload: p }) });
      let closed: unknown = null;
      const sockets = creaOspiteWs({ invia: (p) => other.ricevi({ t: "to-host", payload: p }) });
      // Two guests: each helper numbers its streams from the start.
      const end = relay.relay.collegaOspite((m) => { if (m.t === "to-guest") http.ricevi(m.payload); });
      const other = relay.relay.collegaOspite((m) => { if (m.t === "to-guest") sockets.ricevi(m.payload); });
      end.ricevi({ t: "guest-open", v: 1, installationId: identity.relayId, shareRef: "good" });
      other.ricevi({ t: "guest-open", v: 1, installationId: identity.relayId, shareRef: "good" });
      const status = (await http.chiedi("GET", "/nothing").risposta)?.stato;
      sockets.apri("/ws", { suChiuso: (c, r, s) => { closed = [c, r, s]; } });
      await until(() => closed);
      await client.stop();
      local.stop();
      relay.stop();
      return { status, closed };
    };
    const bun = await run(startBun);
    expect(bun.status).toBe(404);
    expect((bun.closed as unknown[])[2]).toBe(502);
    expect(await run(startRust)).toEqual(bun);
  }, 60_000);

  test("a client with a key that cannot sign refuses to start", async () => {
    expect(await driver.ask("clientStart", { baseUrl: "http://127.0.0.1:9", relayId: "x", secret: "bm90IGEga2V5" })).not.toBe(true);
    const c = creaRelayClient({ baseUrl: "http://127.0.0.1:9", relayId: "x", segreto: "bm90IGEga2V5", trovaLink: () => null, serviRisorsa: async () => ({ status: 200, body: {} }), segnaApertura: () => {} });
    expect(() => c.avvia()).toThrow();
  });
});

// ── The phone tool ──────────────────────────────────────────────────────────

describe("phone: property lists", () => {
  const VALUES: unknown[] = [
    { __selector: "s:", __argument: { WIRPageIdentifierKey: 3, ok: true, no: false, data: { $data: "7b7d" }, name: "é🙂", empty: "", none: null } },
    [0, 1, 255, 256, 4294967295, 4294967296, -1, 1.5, -0.25, 9007199254740991], { "10": "a", b: "c", "2": "d" },
    "x".repeat(14), "x".repeat(15), "x".repeat(300), "é".repeat(20), { $data: "ab".repeat(1000) },
    Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i])), [], {},
  ];
  const revive = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(revive);
    if (v && typeof v === "object") {
      const data = (v as { $data?: string }).$data;
      return data !== undefined ? Buffer.from(data, "hex") : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
    }
    return v;
  };
  const plain = (v: unknown): unknown => {
    if (Buffer.isBuffer(v)) return { $data: v.toString("hex") };
    if (Array.isArray(v)) return v.map(plain);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
    return v;
  };

  test("encoding gives the same bytes, decoding the same values", async () => {
    await same("encodePlist", VALUES, (v) => hex(encodeProperties(revive(v))), (value) => ({ value }));
    const encoded = VALUES.map((v) => hex(encodeProperties(revive(v))));
    await same("decodePlist", encoded, (h) => plain(decodeProperties(Buffer.from(h, "hex"))), (h) => ({ hex: h }));
  });

  test("what cannot be encoded or decoded", async () => {
    for (const value of ["x".repeat(70_000), 1e300]) {
      expect(() => encodeProperties(value)).toThrow();
      expect(await driver.ask("encodePlist", { value })).toHaveProperty("error");
    }
    const one = encodeProperties("a");
    const badTag = Buffer.from(one);
    badTag[8] = 0x70;
    for (const [bytes, error] of [[Buffer.from("nope"), "not a binary plist"], [badTag, "unsupported plist tag 7"]] as const) {
      expect(() => decodeProperties(bytes)).toThrow(error);
      expect(await driver.ask("decodePlist", { hex: hex(bytes) })).toEqual({ error });
    }
    // Truncated or hostile input is an error in Rust, never a crash.
    const loop = Buffer.from(encodeProperties([1]));
    loop[9] = 0;
    for (const bytes of [Buffer.from("bplist00"), one.subarray(0, 20), loop]) expect(await driver.ask("decodePlist", { hex: hex(bytes) })).toHaveProperty("error");
  });
});

describe.skipIf(process.platform === "win32")("phone: the Web Inspector", () => {
  type Pages = Record<string, { WIRURLKey?: string }>;
  function inspector(pages: Pages, name: string) {
    const path = join(scratch, `${name}.sock`);
    rmSync(path, { force: true });
    const received: unknown[] = [];
    const server = createServer((socket) => {
      let inbox = Buffer.alloc(0);
      const send = (__selector: string, __argument: Record<string, unknown>) => {
        const body = encodeProperties({ __selector, __argument });
        const size = Buffer.alloc(4);
        size.writeUInt32BE(body.length);
        socket.write(Buffer.concat([size, body]));
      };
      const sent = (j: unknown) => send("_rpc_applicationSentData:", { WIRMessageDataKey: Buffer.from(typeof j === "string" ? j : JSON.stringify(j)) });
      const dispatch = (m: unknown) => sent({ method: "Target.dispatchMessageFromTarget", params: { message: JSON.stringify(m) } });
      socket.on("data", (d) => {
        inbox = Buffer.concat([inbox, d as Buffer]);
        while (inbox.length >= 4 && inbox.length >= 4 + inbox.readUInt32BE(0)) {
          const n = inbox.readUInt32BE(0);
          const m = decodeProperties(inbox.subarray(4, 4 + n)) as any;
          inbox = inbox.subarray(4 + n);
          const { WIRConnectionIdentifierKey, WIRSenderKey, WIRSocketDataKey, ...rest } = m.__argument;
          const inner = WIRSocketDataKey ? JSON.parse(WIRSocketDataKey.toString()) : undefined;
          received.push([m.__selector, rest, inner]);
          if (m.__selector === "_rpc_getConnectedApplications:") {
            send("_rpc_applicationSentListing:", { WIRApplicationIdentifierKey: "PID:1", WIRListingKey: pages });
          } else if (m.__selector === "_rpc_forwardSocketSetup:") {
            sent("not json");
            sent({ method: "Target.targetCreated", params: { targetInfo: { type: "page", targetId: "page-1" } } });
          } else if (inner && JSON.parse(inner.params.message).method === "Runtime.enable") {
            dispatch({ method: "Console.messageAdded", params: { message: { level: "warning", text: "hello é", url: "http://x/a.js", line: 3 } } });
            dispatch({ method: "Console.messageAdded", params: { message: { url: "http://x", line: 0 } } });
            dispatch({ method: "Runtime.exceptionThrown", params: { exceptionDetails: { text: "boom" } } });
            dispatch({ method: "Runtime.exceptionThrown", params: {} });
            sent({ method: "Target.dispatchMessageFromTarget", params: { message: "{" } });
          }
        }
      });
      socket.on("error", () => {});
    });
    return new Promise<{ path: string; received: unknown[]; close(): void }>((ok) => server.listen(path, () => ok({ path, received, close: () => server.close() })));
  }

  const PAGES: Pages = { "2": { WIRURLKey: "http://other/" }, "7": { WIRURLKey: "http://app/x/" } };
  for (const [name, pages, opts] of [
    ["the page at the url", PAGES, { url: "http://other", seconds: 0.3, reload: true }],
    ["the newest page", PAGES, { seconds: 0.3, reload: false }],
    ["a redirected page", PAGES, { url: "http://gone", seconds: 0.3, reload: false }],
    ["no page at all", {}, { seconds: 0.3, reload: false }],
  ] as const) {
    test(name, async () => {
      const run = async (capture: (path: string) => Promise<unknown>, who: string) => {
        const server = await inspector(pages, who);
        const result = await capture(server.path);
        server.close();
        return { result, received: server.received };
      };
      const bun = await run((p) => captureConsole(p, opts).catch((e) => ({ error: (e as Error).message })), "bun");
      const rust = await run((socket) => driver.ask("capture", { socket, ...opts }), "rust");
      expect(JSON.parse(JSON.stringify(rust))).toEqual(JSON.parse(JSON.stringify(bun)));
    }, 40_000);
  }

  test("no socket is an error for both", async () => {
    const socket = join(scratch, "missing.sock");
    await expect(captureConsole(socket, { seconds: 1, reload: false })).rejects.toThrow();
    expect(await driver.ask("capture", { socket, seconds: 1 })).toHaveProperty("error");
  });
});

describe("phone: the tool", () => {
  type Rule = { match: string; code?: number; stdout?: string; stderr?: string; throws?: string };
  interface Q {
    platform: string;
    rules?: Rule[];
    webkit?: boolean;
    playwright?: string;
    load?: number;
    inspector?: { error?: string; page?: string; lines?: string[] };
    calls: Array<Record<string, unknown>>;
  }

  async function bunPhone(q: Q & { mediaDir: string; stateDir: string }) {
    const journal: unknown[] = [];
    const env: PhoneEnv = {
      platform: q.platform as NodeJS.Platform,
      run: async (cmd, o) => {
        journal.push(["run", cmd, o?.timeoutMs ?? null, o?.stdoutFile !== undefined]);
        const rule = q.rules?.find((r) => cmd.join(" ").includes(r.match));
        if (rule?.throws) throw new Error(rule.throws);
        return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "", stderr: rule?.stderr ?? "" };
      },
      spawn: (cmd, max) => { journal.push(["spawn", cmd, max]); return 999_999_999; },
      mediaDir: q.mediaDir, stateDir: q.stateDir, now: () => 1,
      hasPlaywrightWebkit: async () => q.webkit ?? false,
      playwrightModule: () => q.playwright ?? null,
      sleep: async (s) => { journal.push(["sleep", s]); },
      loadPerCore: () => q.load ?? null,
      ...(q.inspector ? {
        inspectConsole: async (udid, o) => {
          journal.push(["inspect", udid, o.url ?? null, o.seconds, o.reload]);
          if (q.inspector!.error) throw new Error(q.inspector!.error);
          return { page: q.inspector!.page ?? "", lines: q.inspector!.lines ?? [] };
        },
      } : {}),
    };
    const replies: string[] = [];
    for (const call of q.calls) replies.push(await phoneTest(env, call as never));
    return { replies, journal };
  }

  const booted: Rule[] = [
    { match: "list runtimes available", stdout: "iOS 26.5" },
    { match: "list devices", stdout: JSON.stringify({ devices: { rt: [{ name: "topics-phone-iphone", udid: "U1", state: "Booted" }] } }) },
  ];
  const fresh = (types: string[], more: Rule[] = []): Rule[] => [
    ...more,
    { match: "list runtimes available -j", stdout: JSON.stringify({ runtimes: [{ identifier: "old", name: "iOS 17" }, { identifier: "rt", name: "iOS 26.5", supportedDeviceTypes: types.map((name, i) => ({ identifier: `dt${i}`, name })) }] }) },
    { match: "list runtimes", stdout: "iOS 26.5" },
    { match: "list devices", stdout: JSON.stringify({ devices: {} }) },
    { match: "simctl create", stdout: " NEW \n" },
  ];
  const everyAction = (extra: Record<string, unknown> = {}) =>
    ["status", "open", "screenshot", "console", "record_start", "record_stop", "record_stop", "console", "close"].map((action) => ({ action, url: "http://x/", ...extra }));
  const adb: Rule[] = [{ match: "adb devices", stdout: "List of devices attached\r\nphone1\tdevice\r\nemulator-5554\tdevice\r\n" }, { match: "logcat", stdout: "log" }];

  const CASES: Record<string, Q> = {
    "ios, every action, with the inspector": { platform: "darwin", rules: booted, inspector: { page: "http://x/", lines: ["[log] a"] }, calls: everyAction() },
    "ios, silent page, odd seconds": { platform: "darwin", rules: booted, inspector: {}, calls: everyAction({ seconds: 500 }) },
    "ios, inspector failing": { platform: "darwin", rules: [...booted, { match: "log show", stdout: Array.from({ length: 90 }, (_, i) => `l${i}`).join("\n") }], inspector: { error: "socket gone" }, calls: everyAction({ seconds: 1.5 }) },
    "ios, no inspector": { platform: "darwin", rules: booted, calls: everyAction() },
    "ios, creates and boots": { platform: "darwin", rules: fresh(["iPad", "iPhone 17 Pro", "iPhone 17"]), calls: [{ action: "open", url: "http://x" }] },
    "ios, only an odd iPhone": { platform: "darwin", rules: fresh(["iPhone Air"], [{ match: "simctl boot", code: 1, stderr: "current state: Booted" }]), calls: [{ action: "screenshot" }] },
    "ios, no device type": { platform: "darwin", rules: fresh(["iPad"]), calls: [{ action: "screenshot" }] },
    "ios, create fails": { platform: "darwin", rules: fresh(["iPhone 17"], [{ match: "simctl create", code: 1, stderr: " nope " }]), calls: [{ action: "screenshot" }] },
    "ios, boot fails": { platform: "darwin", rules: fresh(["iPhone 17"], [{ match: "simctl boot", code: 1, stderr: "kaput" }]), calls: [{ action: "screenshot" }] },
    "ios, commands fail": { platform: "darwin", rules: [{ match: "openurl", code: 1, stderr: "bad url" }, { match: "screenshot", code: 1, stderr: "black" }, ...booted], calls: [{ action: "open", url: "http://x" }, { action: "screenshot" }, { action: "open" }, { action: "open", url: "" }] },
    "ios, run throws": { platform: "darwin", rules: [{ match: "list devices", throws: "spawn failed" }, ...booted], calls: [{ action: "status" }] },
    "ios, asked but missing": { platform: "darwin", rules: [{ match: "list runtimes", code: 1 }], calls: [{ action: "open", url: "u", backend: "ios-simulator" }] },
    "ios, busy, auto falls back to WebKit": { platform: "darwin", load: 8, webkit: true, playwright: "/pw/index.js", rules: [{ match: "node ", stdout: "[]" }, ...fresh(["iPhone 17"])], calls: everyAction() },
    "ios, busy, asked by name": { platform: "darwin", load: 8.04, webkit: true, rules: fresh(["iPhone 17"]), calls: [{ action: "open", url: "u", backend: "ios-simulator" }, { action: "record_stop", backend: "ios-simulator" }] },
    "ios, busy, no WebKit": { platform: "darwin", load: 2, rules: fresh(["iPhone 17"]), calls: [{ action: "screenshot" }] },
    "ios, busy, already booted": { platform: "darwin", load: 8, webkit: true, rules: booted, calls: everyAction() },
    "ios, under the limit": { platform: "darwin", load: 1.5, webkit: true, rules: fresh(["iPhone 17"]), calls: [{ action: "open", url: "u" }] },
    "ios off macOS": { platform: "linux", webkit: true, calls: [{ action: "open", url: "u", backend: "ios-simulator" }] },
    "android, every action": { platform: "win32", rules: adb, calls: everyAction({ device: "android" }) },
    "android, nothing running": { platform: "linux", rules: [{ match: "adb devices", stdout: "List\n" }], calls: [{ action: "status", backend: "android-emulator" }] },
    "android, adb missing": { platform: "linux", rules: [{ match: "adb devices", throws: "ENOENT" }], calls: [{ action: "status", device: "android" }] },
    "android, commands fail": { platform: "linux", rules: [{ match: "screencap", code: 1, stderr: " denied " }, ...adb], calls: [{ action: "screenshot", device: "android" }, { action: "open", device: "android" }] },
    "webkit, every action": { platform: "linux", webkit: true, playwright: "/pw/index.js", rules: [{ match: "node ", stdout: 'noise\n["[log] hi"]\n' }], calls: everyAction() },
    "webkit, run fails": { platform: "linux", webkit: true, playwright: "/pw/index.js", rules: [{ match: "node ", code: 1, stderr: "crashed\n" }], calls: [{ action: "open", url: "u" }] },
    "webkit, module missing": { platform: "linux", webkit: true, calls: [{ action: "open", url: "u" }] },
    "nothing available, and cloud": { platform: "win32", calls: [{ action: "open", url: "u" }, { action: "open", url: "u", backend: "webkit-playwright" }, { action: "open", backend: "cloud" }] },
  };

  for (const [name, q] of Object.entries(CASES)) {
    test(name, async () => {
      const run = async (who: string, ask: (full: Q & { mediaDir: string; stateDir: string }) => Promise<unknown>) => {
        const dir = mkdtempSync(join(scratch, `${who}-phone-`));
        const out = await ask({ ...q, mediaDir: join(dir, "m"), stateDir: join(dir, "s") });
        return JSON.parse(JSON.stringify(out).replaceAll(JSON.stringify(dir).slice(1, -1), "DIR"));
      };
      const bun = await run("bun", bunPhone);
      const rust = await run("rust", (full) => driver.ask("phoneTest", full as never));
      expect(rust).toEqual(bun);
    });
  }

  test("backend choice, notes, script and socket lookup", async () => {
    const picks = [
      { platform: "linux" }, { platform: "linux", webkit: true }, { platform: "darwin", rules: booted }, { platform: "linux", backend: "cloud" },
      { platform: "linux", backend: "ios-simulator" }, { platform: "linux", device: "android" },
    ];
    await same("pickBackend", picks, (q: any) => pickBackend({
      platform: q.platform, hasPlaywrightWebkit: async () => q.webkit ?? false,
      run: async (cmd: string[]) => ({ code: 0, stderr: "", stdout: q.rules?.find((r: Rule) => cmd.join(" ").includes(r.match))?.stdout ?? "" }),
    } as unknown as PhoneEnv, q.backend, q.device), (q) => q);
    expect(await driver.ask("backendNotes")).toEqual(BACKEND_NOTES);
    await same("webkitScript", [{ url: 'http://x/"\\\n', out: "/o.png", waitMs: 0, playwright: "/pw" }, { url: "u", out: "é", waitMs: 1500, playwright: "p" }], (a) => webkitScript(a.url, a.out, a.waitMs, a.playwright), (a) => a);
    const lsof: Rule = { match: "lsof", stdout: "p11\nn/private/other.sock\np22\nn/x/com.apple.webinspectord_sim.socket\np33\nn/y/com.apple.webinspectord_sim.socket\n" };
    const sockets = [
      { udid: "U1", rules: [lsof, { match: "-p 22", stdout: "launchd_sim /d/U0" }, { match: "-p 33", stdout: "launchd_sim /d/U1" }] },
      { udid: "U9", rules: [lsof] }, { udid: "U1", rules: [{ match: "lsof", code: 1 }] },
    ];
    await same("findSocket", sockets, (q) => findInspectorSocket(async (cmd) => {
      const rule = (q.rules as Rule[]).find((r) => cmd.join(" ").includes(r.match));
      return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "" };
    }, q.udid), (q) => q);
  });
});
