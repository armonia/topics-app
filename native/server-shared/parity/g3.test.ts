/**
 * @covers RUSTSRV-05
 * Group g3 (relay crypto and transport, auth codes, signatures, principals,
 * orgs, outbound gate, front channel, path containment) against Bun: the same
 * inputs, refusals first.
 *
 *   bun test ./parity/g3.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { agentAuthOk } from "../../../server/lib/agent-auth";
import { adoptFrontCaller, answerFrontGate, answerFrontPing, answerFrontPublish, closeChannel, frontVerdict, openChannel, peerAddress, publicUrl } from "../../../server/lib/front-channel";
import { isViaTunnel } from "../../../server/lib/tunnel";
import * as orgs from "../../../scripts/lib/orgs";
import * as gate from "../../../server/lib/outbound-gate";
import { anyInsideDir, isInsideDir } from "../../../scripts/lib/bundle/path-containment";
import { principalsRev, resolvePrincipals } from "../../../server/lib/principals";
import { enrollPersonKey, isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../../../server/lib/person-signature";
import { keyFingerprint, setRootAnchorForTests, setRootInstallerForTests, trustFileOwnerForTests } from "../../../server/lib/person-key-store";
import { approvePersonKey, resetPersonKeyApprovalForTests } from "../../../server/lib/person-key-approval";
import { internalRequest } from "../../../server/lib/abort-cause";
import { resolveRequestSigner } from "../../../server/lib/request-signer";
import { mintSessionToken, SESSION_KEY_HEADER, SESSION_TOKEN_HEADER } from "../../../scripts/lib/bridge/session-token";
import { resolveIdentity } from "../../../server/lib/identity";
import { hashToken } from "../../../server/lib/device-auth";
import { topicsHome } from "../../../scripts/lib/state/daemon-state";
import { TASKS_DDL } from "../../../server/db/test-schema";
import * as askClass from "../../../shared/ask-class";
import * as askImages from "../../../shared/ask-images";
import { CODICI_AUTH, isCodiceAuth } from "../../../shared/auth-codes";
import { BrowserWsChunkAssembler, chunkText, hostEventFrames } from "../../../shared/browser-ws-chunks";
import { channelKindOfIcon } from "../../../shared/channel-origin";
import * as slow from "../../../shared/gate-slowdown";
import { HUB_LIVE_TOPICS } from "../../../shared/hub-live";
import { MOTIVI_LICENZA } from "../../../shared/licenza-motivi";
import * as copy from "../../../shared/person-copy";
import { presenceLines, presenceSummary } from "../../../shared/presence-phrase";
import * as crypt from "../../../shared/relay-crypto";
import * as http from "../../../shared/relay-http";
import * as ident from "../../../shared/relay-identita";
import * as ws from "../../../shared/relay-ws";
import { bunSide, startDriver, type Answer } from "./harness";

let driver: ReturnType<typeof startDriver>;
const root = mkdtempSync(join(tmpdir(), "g3-"));
beforeAll(() => { driver = startDriver(); }, 600_000);
afterAll(() => { driver?.stop(); setRootAnchorForTests(undefined); rmSync(root, { recursive: true, force: true }); });

/** Same value, or both refusing by throwing (the messages of a runtime are its own). */
async function same(fn: string, run: () => unknown, ...args: unknown[]) {
  const bun = bunSide(run);
  const rust = await driver.call(fn, ...args);
  const shown = `${fn} ${JSON.stringify(args).slice(0, 600)}`;
  if ("error" in bun) expect("error" in rust, `${shown}: Bun threw ${bun.error}, Rust answered ${JSON.stringify(rust)}`).toBe(true);
  else expect({ shown, ...rust }).toEqual({ shown, ...bun } as never);
}

const ok = (a: Answer): any => {
  if ("error" in a) throw new Error(a.error);
  return a.ok;
};

/** A deterministic generator, so a failure repeats. */
function random(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}
function words(seed: number, alphabet: string[], count: number, max: number): string[] {
  const r = random(seed);
  return Array.from({ length: count }, () => Array.from({ length: Math.floor(r() * max) }, () => alphabet[Math.floor(r() * alphabet.length)]).join(""));
}

const SPACES = [" ", "\t", "\n", "\r", "\u00a0", "\u2028", "\ufeff", "\u0085", "\u3000", "\u200b"];

describe("string rules shared by the refusals", () => {
  test("base64 as Buffer.from and atob read it", async () => {
    const alphabet = [..."ABCQUJDxyz0189+/-_", "=", " ", "\n", "\t", "!", ".", "é", "Ā", "Ľ", "Ł", "İ", "😀", "ƽ", "\u00a0", "%", ","];
    for (const s of words(1, alphabet, 1500, 14)) {
      await same("base64.node", () => [...Buffer.from(s, "base64")], s);
      await same("base64.atob", () => { try { return [...atob(s)].map((c) => c.charCodeAt(0)); } catch { return null; } }, s);
    }
  }, 60_000);

  test("Number(text)", async () => {
    const alphabet = [..."0123456789.eE+-xXbBoO ", "Infinity", "NaN", "inf", "_", "\t", "\u00a0", "\ufeff"];
    for (const s of ["", "1", " 1 ", "0x1", "0X01", "01", "1e0", "+1", "1.", ".1", "-0x1", "Infinity", "-Infinity", "inf", "1_0", ...words(2, alphabet, 800, 6)]) {
      await same("base64.number", () => (Number.isFinite(Number(s)) ? String(Number(s)) : "null"), s);
    }
  }, 60_000);

  test("closed lists and constants", async () => {
    const lists = ok(await driver.call("lists.all"));
    expect(lists).toEqual(JSON.parse(JSON.stringify({ auth: CODICI_AUTH, licence: MOTIVI_LICENZA, hub: HUB_LIVE_TOPICS, classes: askClass.ASK_CLASSES, schema: askClass.HUMAN_ASK_CLASS_SCHEMA, roles: orgs.ORG_ROLES })));
    for (const v of [...CODICI_AUTH, "", "UNKNOWN_DEVICE", "unknown_device ", "nope", 3, null]) await same("auth_codes.isCodiceAuth", () => isCodiceAuth(v), v);
  });
});

describe("relay crypto", () => {
  test("each side opens what the other sealed, for every key length", async () => {
    for (const bytes of [16, 24, 32]) {
      const key = crypt.aB64u(randomBytes(bytes));
      for (const text of ["", "hello", "\ufeffbom first", "àèì 🇮🇹 " + "x".repeat(20_000)]) {
        const fromBun = await crypt.sigilla(key, text);
        expect(ok(await driver.call("relay_crypto.apri", key, fromBun))).toBe(await crypt.apri(key, fromBun));
        const fromRust = ok(await driver.call("relay_crypto.sigilla", key, text));
        expect(await crypt.apri(key, fromRust)).toBe(await crypt.apri(key, fromBun));
        expect(fromRust.split(".")[1]).not.toBe(fromBun.split(".")[1]);
      }
    }
  });

  test("every way of failing is the same null", async () => {
    const key = crypt.nuovaChiave();
    const good = await crypt.sigilla(key, "transfer 10");
    const [v, iv, ct] = good.split(".") as [string, string, string];
    const flip = (s: string, at = 0) => { const b = crypt.daB64u(s); b[at] ^= 1; return crypt.aB64u(b); };
    const envelopes = [
      "", "x", "1.2", "1...", "9.abc.def", "1.zzz.zzz", `2.${iv}.${ct}`, `${v}.${flip(iv)}.${ct}`, `${v}.${iv}.${flip(ct)}`,
      `${v}.${iv}.${flip(ct, crypt.daB64u(ct).length - 1)}`, `${v}.${iv}.${ct.slice(0, 10)}`, `${v}.${iv}.`, `${v}..${ct}`,
      `${v}.${iv}.${ct}.`, `${good}.x`, `${v}.${crypt.aB64u(randomBytes(16))}.${ct}`, `${v}.${iv}!.${ct}`, `${v}.${iv}.${ct}=`,
      // Spellings `Number` and the decoder accept: Bun opens them, so must Rust.
      `01.${iv}.${ct}`, ` 1 .${iv}.${ct}`, `0x1.${iv}.${ct}`, `1e0.${iv}.${ct}`, `+1.${iv}.${ct}`, `1. ${iv}.${ct}`, `1.${iv}.${ct} `,
      `1.${iv}.${ct}\n\n\n\n`, `1.${iv}=.${ct}`,
    ];
    for (const b of envelopes) expect({ b, r: ok(await driver.call("relay_crypto.apri", key, b)) }).toEqual({ b, r: await crypt.apri(key, b) });
    for (const k of ["", "short", crypt.aB64u(randomBytes(31)), crypt.aB64u(randomBytes(33)), crypt.aB64u(randomBytes(32)), "!!!!", key.slice(1), `${key}=`, `${key} `, key.replace(/-/g, "+")]) {
      expect({ k, r: ok(await driver.call("relay_crypto.apri", k, good)) }).toEqual({ k, r: await crypt.apri(k, good) });
      const bunSeals = await crypt.sigilla(k, "t").then(() => true, () => false);
      expect({ k, seals: !("error" in (await driver.call("relay_crypto.sigilla", k, "t"))) }).toEqual({ k, seals: bunSeals });
    }
  });

  test("keys, base64url and the link", async () => {
    const a = ok(await driver.call("relay_crypto.nuovaChiave"));
    expect(crypt.daB64u(a).length).toBe(32);
    expect(ok(await driver.call("relay_crypto.nuovaChiave"))).not.toBe(a);
    for (const n of [0, 1, 2, 3, 31]) { const b = [...randomBytes(n)]; await same("relay_crypto.aB64u", () => crypt.aB64u(new Uint8Array(b)), b); }
    const bases = ["https://topics.example.test", "https://topics.example.test/", "https://h.test/base/?q=1#old", "https://h.test:443/a//", "http://[::1]:80/x", "mailto:a@b", "not a url", "", "file:///tmp/x", "HTTPS://H.TEST/%7e"];
    const parts = ["inst-1", "a/b?c#d", "é 🇮🇹", "..", "%2e", "", "!'()*-_.~", "#k", "a b\n<>\"`{}"];
    for (const base of bases) for (const p of parts) await same("relay_crypto.componiLink", () => crypt.componiLink(base, p, "ref", p), base, p, "ref", p);
  });
});

describe("relay http and ws heads", () => {
  const headerNames = ["Accept", "Host", "HOST", "x-forwarded-for", "X-Real-IP", "cf-connecting-ip", "content-length", "content-encoding", "set-cookie", "Sec-WebSocket-Key", "a b", "a:b", "a\r\nb", "", "\u212a-eep", "İd", "x".repeat(256), "x".repeat(257), "proxy-authorization", "upgrade"];
  const values = ["ok", "a\r\nInjected: 1", "tab\there", "nul\u0000", "del\u007f", "é", "\u0085", "v".repeat(8192), "v".repeat(8193), "😀".repeat(4096), "😀".repeat(4097), ""];
  const pairs: [string, string][] = [...headerNames.map((n): [string, string] => [n, "ok"]), ...values.map((v): [string, string] => ["x-v", v])];

  test("header filters", async () => {
    for (const list of [[], pairs, Array.from({ length: 130 }, (_, i): [string, string] => [`h${i}`, "v"])]) {
      await same("relay_http.intestazioniRichiesta", () => http.intestazioniRichiesta(list), list);
      await same("relay_http.intestazioniRisposta", () => http.intestazioniRisposta(list), list);
      await same("relay_ws.intestazioniUpgrade", () => ws.intestazioniUpgrade(list), list);
    }
  });

  test("request, response and socket heads", async () => {
    const h = [["a", "b"]];
    const raws = [
      "", "x", "null", "[]", "3", '"s"', "{}", "{", '{"m":"GET","p":"/"}', '{"m":"get","p":"/"}', '{"m":"CONNECT","p":"/"}', '{"m":"TRACE","p":"/"}',
      '{"m":"GET","p":3}', '{"m":"GET"}', '{"m":"GET","p":"/","h":null}', '{"m":"GET","p":"/","h":{}}', '{"m":"GET","p":"/","h":[["a"]]}',
      '{"m":"GET","p":"/","h":[["a",1]]}', '{"m":"GET","p":"/","h":[["a","b","c"]]}', '{"m":"GET","p":"/","h":[]}',
      JSON.stringify({ m: "GET", p: "/", h: Array(100).fill(["a", "b"]) }), JSON.stringify({ m: "GET", p: "/", h: Array(101).fill(["a", "b"]) }),
      JSON.stringify({ m: "POST", p: "/a", h, ip: "1.2.3.4", extra: 1 }), '{"m":"GET","p":"/","ip":"999.1.1.1"}', '{"m":"GET","p":"/","ip":5}',
      '{"m":"GET","p":"/","x":1e999}', '{"m":"GET","p":"/","m":"PUT"}', '{"m":"GET","p":"/"} ', '\ufeff{"m":"GET","p":"/"}', '{"m":"GET","p":"/",}',
      "{'m':'GET'}", '{"m":"GET","p":"/\\u0041\\n"}', '{"m":"GET","p":"/","x":01}', '{"m":"GET","p":"/","x":1.}', '{"m":"GET","p":"/\n"}',
      JSON.stringify({ m: "GET", p: "/" + "x".repeat(16_384) }), JSON.stringify({ m: "GET", p: "/", x: "😀".repeat(8200) }),
      '{"re":1,"s":200}', '{"re":-1,"s":200}', '{"re":1.5,"s":200}', '{"re":1.0,"s":101}', '{"re":1,"s":99}', '{"re":1,"s":600}', '{"re":"1","s":200}', '{"re":1,"s":404,"h":[["a","b"]]}', '{"re":1,"s":200,"h":3}',
      '{"p":"/ws"}', '{"p":"/ws","h":[["cookie","a=1"]],"sp":["chat","v2"]}', '{"p":"/ws","sp":"chat"}', '{"p":"/ws","sp":["a b"]}', '{"p":"/ws","sp":["a,b"]}', '{"p":"/ws","sp":[""]}', '{"p":"/ws","sp":null}',
      JSON.stringify({ p: "/", sp: Array(16).fill("a") }), JSON.stringify({ p: "/", sp: Array(17).fill("a") }), JSON.stringify({ p: "/", sp: ["a".repeat(129)] }),
      '{"re":2,"s":101,"sp":"chat"}', '{"re":2,"s":101,"sp":""}', '{"re":2,"s":101,"sp":1}', '{"re":2,"s":101,"sp":"a b"}',
      '{"w":3}', '{"w":-3}', '{"w":3.2}', '{"w":null}',
      '{"c":1000,"r":""}', '{"c":999,"r":""}', '{"c":5000,"r":""}', '{"c":1006,"r":"x"}', '{"c":1000}', '{"c":"1000","r":""}', JSON.stringify({ c: 1000, r: "r".repeat(512) }), JSON.stringify({ c: 1000, r: "r".repeat(513) }),
    ];
    for (const raw of raws) {
      await same("relay_http.leggiTestaRichiesta", () => http.leggiTestaRichiesta(raw), raw);
      await same("relay_http.leggiTestaRisposta", () => http.leggiTestaRisposta(raw), raw);
      await same("relay_ws.leggiTestaWs", () => ws.leggiTestaWs(raw), raw);
      await same("relay_ws.leggiTestaWsAperto", () => ws.leggiTestaWsAperto(raw), raw);
      await same("relay_ws.leggiTestaWsChiuso", () => ws.leggiTestaWsChiuso(raw), raw);
      await same("relay_ws.leggiChiusuraWs", () => ws.leggiChiusuraWs(raw), raw);
      await same("relay_ws.leggiChiusuraWs", () => ws.leggiChiusuraWs(new TextEncoder().encode(raw)), [...new TextEncoder().encode(raw)]);
    }
    const head = { m: "GET", p: "/a", h: [["a", "b"] as [string, string]], ip: "::1" };
    await same("relay_http.scriviTesta", () => http.scriviTesta(head), head);
    await same("relay_ws.scriviTestaWs", () => ws.scriviTestaWs({ re: 1, s: 101, sp: "a" }), { re: 1, s: 101, sp: "a" });
    await same("relay_ws.scriviChiusuraWs", () => ws.scriviChiusuraWs({ c: 1000, r: "bye\n" }), 1000, "bye\n");
    for (const c of [999, 1000, 1001, 1005, 1006, 2999, 3000, 4999, 5000, 1000.5]) await same("relay_ws.codiceInviabile", () => ws.codiceInviabile(c), c);
  });

  test("the address of whoever knocks", async () => {
    const fixed = ["1.2.3.4", "255.255.255.255", "256.1.1.1", "1.2.3", "1.2.3.4.5", "::1", "::ffff:1.2.3.4", "fe80::1%eth0", "a:b", ":", "::::::", "1:2.3.4.5", ".1.2.3:", "g::1", "1.2.3.4\n", "١.2.3.4", "", "a".repeat(44) + ":", "a".repeat(45) + ":"];
    for (const v of [...fixed, ...words(3, [..."0123459af:.", "g", " "], 1200, 12)]) await same("relay_http.ipAccettabile", () => http.leggiTestaRichiesta(JSON.stringify({ m: "GET", p: "/", ip: v }))?.ip !== undefined, v);
  }, 60_000);

  test("the path never picks the destination", async () => {
    const fixed = ["/", "/a?b=1#c", "//evil.test/x", "http://evil.test/", "/\\evil.test", "\\\\evil", "/a b", "/a\tb", "/a\u0000", "/a\u00a0", "a", "", "/..//evil.test", "/%2e%2e/x", "/.//x", "/@evil.test", "/:80", "/é?è=ì", "/a|b^c`d{e}<f>\"g'h", "/%zz", "/?", "/#", "/a/./b/../c", "/" + "x".repeat(8191), "/" + "x".repeat(8192), "/%2F%2Fevil", "/\u0085", "/\u200b", "/a\u2028"];
    const paths = [...fixed, ...words(4, [..."abc/.?#%2eE@:;&=|^`{}\"'<>[]!$*+,~-_", "é", "\\", " ", "%2e", "..", "//"], 500, 10).map((w) => `/${w}`)];
    for (const port of [3000, 80, 443, 1, 65535, 0, 65536, 1.5, -1]) {
      for (const tls of [false, true]) {
        for (const p of port === 3000 ? paths : paths.slice(0, 8)) await same("relay_http.risolviUrlLocale", () => http.risolviUrlLocale(port, p, tls)?.toString() ?? null, port, p, tls);
      }
    }
  }, 120_000);
});

describe("relay host proof", () => {
  const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
  async function proofFor(segreto: string, publicKey: Buffer, id: string, at: number) {
    const key = { key: Buffer.from(segreto, "base64url"), format: "der" as const, type: "pkcs8" as const };
    return ident.encodeHostProof(at, publicKey, sign("sha256", ident.hostProofPayload(id, at), { ...key, dsaEncoding: "ieee-p1363" }));
  }

  test("Bun signs with a Rust identity, Rust and Bun agree on every proof", async () => {
    const { createPublicKey, createPrivateKey } = await import("node:crypto");
    for (const identity of [ok(await driver.call("relay_identita.createRelayIdentity")), await ident.createRelayIdentity()]) {
      const privateKey = createPrivateKey({ key: Buffer.from(identity.segreto, "base64url"), format: "der", type: "pkcs8" });
      const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
      const id = identity.relayId as string;
      expect(ident.relayIdFromDigest(createHash("sha256").update(spki).digest())).toBe(id);
      const now = 1_700_000_000_000;
      const good = await proofFor(identity.segreto, spki, id, now);
      const [t, pk, sig] = good.split(".") as [string, string, string];
      const flip = (s: string, at: number) => { const b = Buffer.from(s, "base64url"); b[at] ^= 1; return b64u(b); };
      const withKey = (bytes: Buffer) => [`${t}.${b64u(bytes)}.${sig}`, ident.relayIdFromDigest(createHash("sha256").update(bytes).digest())] as const;
      const resign = (bytes: Buffer): [string, string] => {
        const rid = ident.relayIdFromDigest(createHash("sha256").update(bytes).digest());
        return [ident.encodeHostProof(now, bytes, sign("sha256", ident.hostProofPayload(rid, now), { key: privateKey, dsaEncoding: "ieee-p1363" })), rid];
      };
      const hybrid = Buffer.from(spki); hybrid[26] = 0x06 | (spki[90]! & 1);
      const s = Buffer.from(sig, "base64url");
      const n = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
      const highS = Buffer.concat([s.subarray(0, 32), Buffer.from((n - BigInt("0x" + s.subarray(32).toString("hex"))).toString(16).padStart(64, "0"), "hex")]);
      const cases: Array<[string, string, number]> = [
        [good, id, now], [good, id, now + 60_000], [good, id, now + 60_001], [good, id, now - 30_000], [good, id, now - 30_001],
        [good, `${id}x`, now], [good, "short", now], [good, "", now], [`0${good}`, id, now], [`${t}.0.${sig}`, id, now], [`${good} `, id, now], [`${good}\n`, id, now],
        [`${t}.${pk}.${sig}.x`, id, now], [`${t}.${pk}`, id, now], ["", id, now], [`${t}.${pk}.${flip(sig, 3)}`, id, now], [`${t}.${flip(pk, 60)}.${sig}`, id, now],
        [`${Number(t) + 1}.${pk}.${sig}`, id, now], [`${t}.${pk}.${b64u(highS)}`, id, now], [`${t}.${pk}.${sig}AA`, id, now], [`${t}.${pk}.${sig.slice(0, -2)}`, id, now],
        [`${t}.${pk}.${b64u(Buffer.alloc(64))}`, id, now], [`9999999999999999.${pk}.${sig}`, id, now], [`${t}.${pk}AAA.${sig}`, id, now],
        [...resign(Buffer.concat([spki, Buffer.from([0])])), now], [...resign(hybrid), now], [...withKey(Buffer.alloc(91)), now], [...withKey(randomBytes(91)), now],
      ];
      for (const [p, rid, at] of cases) {
        const bun = await ident.verifyHostProof(p, rid, at);
        const rust = ok(await driver.call("relay_identita.verifyHostProof", p, rid, at));
        expect({ p, rid, at, ok: rust }).toEqual({ p, rid, at, ok: bun });
      }
      expect(await ident.verifyHostProof(good, id, now)).toBe(true);
    }
    await same("relay_identita.hostProofPayload", () => new TextDecoder().decode(ident.hostProofPayload("abc", 5)), "abc", 5);
  });
});

describe("path containment", () => {
  const posixParts = ["a", "b", "ab", "a-secret", "..", ".", "", " ", "..a", "A"];
  const winParts = [...posixParts, "C:", "c:", "D:", "\\", "?", "é", "É", "K", "İ", "server", "share"];

  function paths(seed: number, parts: string[], seps: string[], heads: string[]): string[] {
    const r = random(seed);
    const pick = <T>(l: T[]) => l[Math.floor(r() * l.length)]!;
    return Array.from({ length: 2400 }, () => pick(heads) + Array.from({ length: Math.floor(r() * 4) }, () => pick(parts)).join(pick(seps)));
  }

  test("posix rules", async () => {
    const list = paths(5, posixParts, ["/", "/", "//"], ["/", "/", "//", "", "/a/", "../"]);
    for (let i = 0; i + 1 < list.length; i += 2) {
      await same("path_containment.isInsideDir", () => isInsideDir(list[i]!, list[i + 1]!, "linux"), list[i], list[i + 1], "linux");
      const child = `${list[i + 1]}/x`;
      await same("path_containment.isInsideDir", () => isInsideDir(child, list[i + 1]!, "linux"), child, list[i + 1], "linux");
    }
    await same("path_containment.anyInsideDir", () => anyInsideDir(["", "/r/x"], "/r", "linux"), ["", "/r/x"], "/r", "linux");
    await same("path_containment.anyInsideDir", () => anyInsideDir([""], "/", "linux"), [""], "/", "linux");
  }, 120_000);

  test("windows rules", async () => {
    const list = paths(6, winParts, ["\\", "\\", "/", "\\\\"], ["C:\\", "C:\\", "c:/", "C:", "D:\\", "\\\\server\\share\\", "\\\\server\\", "\\\\", "\\", "", "\\\\?\\C:\\", "\\\\.\\"]);
    let driveless = 0;
    const same2 = async (a: string, b: string) => {
      // Without a drive or a share (never the case on a real Windows, where the working folder
      // gives one) Bun's `relative` answers `..ab` for a sibling, and the sibling passes: Rust
      // refuses there. Rust must never accept what Bun refuses.
      if (/^([A-Za-z]:|\\\\)/.test(win32.resolve(b))) return same("path_containment.isInsideDir", () => isInsideDir(a, b, "win32"), a, b, "win32");
      driveless++;
      if (ok(await driver.call("path_containment.isInsideDir", a, b, "win32"))) expect({ a, b, bun: isInsideDir(a, b, "win32") }).toEqual({ a, b, bun: true });
    };
    for (let i = 0; i + 1 < list.length; i += 2) {
      await same2(list[i]!, list[i + 1]!);
      await same2(`${list[i + 1]}\\x`, list[i + 1]!);
      await same2(list[i]!.toUpperCase(), list[i]!);
    }
    expect(driveless).toBeGreaterThan(0);
    // The defect itself, so that a fix in Bun is noticed.
    expect(isInsideDir("\\ab", "\\a", "win32")).toBe(true);
    expect(ok(await driver.call("path_containment.isInsideDir", "\\ab", "\\a", "win32"))).toBe(false);
    const roots = ["\\", "\\\\.\\", "\\\\", "C:\\", "C:", "\\\\server\\a"];
    for (const dir of roots) for (const child of [...roots, "D:\\", "D:\\a", "D:", "\\a", "\\server\\a\\x", "\\\\s\\h"]) await same2(child, dir);
  }, 120_000);
});

/** The device schema the Bun tests build: tasks, topics and migrations 080-084. */
function deviceDb(name: string, migrate = true): { db: Database; file: string } {
  const file = join(root, `${name}.db`);
  const db = new Database(file, { create: true });
  db.run(TASKS_DDL);
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, session_key TEXT, updated_at INTEGER)");
  if (migrate) {
    for (const m of ["080-devices.sql", "082-task-shares.sql", "083-grants.sql", "084-people-orgs.sql"]) {
      db.run(readFileSync(join(import.meta.dir, "../../../server/db/migrations", m), "utf8"));
    }
  }
  db.run("CREATE TABLE IF NOT EXISTS screen_devices (device_id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE IF NOT EXISTS node_devices (device_id TEXT PRIMARY KEY)");
  return { db, file };
}
const person = (db: Database, id: string, revoked: number | null = null) =>
  db.query("INSERT INTO people (id, display_name, created_at, revoked_at, origin, rev, updated_at) VALUES (?,?,1,?,'local',1,1)").run(id, id, revoked);
const device = (db: Database, id: string, owner: string | null, revoked: number | null = null) =>
  db.query("INSERT INTO devices (id, name, token_hash, created_at, role, person_id, revoked_at) VALUES (?,?,?,1,'owner',?,?)").run(id, id, hashToken(id), owner, revoked);
const owns = (db: Database, id: string, def = 0) => db.query("INSERT INTO installation_owners (person_id, added_at, is_default) VALUES (?,1,?)").run(id, def);
const org = (db: Database, id: string, created = 1, revoked: number | null = null) =>
  db.query("INSERT INTO orgs (id, name, created_at, revoked_at, origin, rev, updated_at) VALUES (?,?,?,?,'local',1,1)").run(id, id, created, revoked);
const member = (db: Database, o: string, p: string, role = "member", revoked: number | null = null, blocked: number | null = null) =>
  db.query("INSERT INTO org_members (org_id, person_id, role, joined_at, revoked_at, local_blocked_at, rev, updated_at) VALUES (?,?,?,1,?,?,1,1)").run(o, p, role, revoked, blocked);

describe("principals and orgs", () => {
  function world(name: string) {
    const { db, file } = deviceDb(name);
    for (const [p, revoked] of [["own", null], ["guest", null], ["gone", 5], ["own2", null]] as const) person(db, p, revoked);
    owns(db, "own2", 0);
    for (const [d, p, r] of [["d-own", "own2", null], ["d-guest", "guest", null], ["d-gone", "gone", null], ["d-none", null, null], ["d-revoked", "own2", 3], ["d-ghost", "nobody", null]] as const) {
      try { device(db, d, p, r); } catch { /* the foreign key refused it */ }
    }
    org(db, "o-live", 2); org(db, "o-old", 1, 9); org(db, "o-other", 3); org(db, "o-nobody", 4);
    member(db, "o-live", "own2", "owner"); member(db, "o-live", "guest", "admin"); member(db, "o-live", "own", "member", 4);
    member(db, "o-old", "guest", "owner"); member(db, "o-other", "guest", "member", null, 4); member(db, "o-other", "own2", "member");
    member(db, "o-nobody", "gone", "owner", null, 2);
    return { db, file };
  }

  test("every branch of the two hops falls towards less power", async () => {
    const full = world("principals");
    const bare = deviceDb("principals-old", false);
    bare.db.run("CREATE TABLE devices (id TEXT PRIMARY KEY, person_id TEXT, revoked_at INTEGER)");
    for (const { db, file } of [full, bare]) {
      for (const d of ["d-own", "d-guest", "d-gone", "d-none", "d-revoked", "d-ghost", "unknown", "", "d-own' OR 1=1 --"]) {
        await same("principals.resolvePrincipals", () => resolvePrincipals(db, d), file, d);
      }
      await same("principals.principalsRev", () => principalsRev(db), file);
    }
  });

  test("the organization questions", async () => {
    const full = world("orgs");
    const dead = world("orgs-dead");
    dead.db.run("UPDATE orgs SET revoked_at = 1 WHERE id IN (SELECT org_id FROM installation)");
    const bare = deviceDb("orgs-old", false);
    for (const { db, file } of [full, dead, bare]) {
      const installed = (orgs.installationOrgId(db) ?? "o-live");
      for (const o of ["o-live", "o-old", "o-other", "o-nobody", "nope", installed]) {
        for (const p of ["own", "own2", "guest", "gone", "nope", "", null]) {
          const d = p === "guest" ? "d-guest" : p === "gone" ? "d-none" : p === "own" ? "d-revoked" : p;
          await same("orgs.all", () => ({
            installation: orgs.installationOrgId(db), alive: orgs.orgAlive(db, o), members: orgs.liveMemberCount(db, o),
            role: orgs.orgRole(db, o, p), admin: orgs.canAdministerOrg(db, o, p), owners: orgs.liveOwnerCount(db, o),
            acting: orgs.actingPersonId(db, d),
          }), file, o, p, d);
        }
      }
    }
  });
});

describe("agent gate and request signer", () => {
  const token = "ab12".repeat(16);

  test("only the daemon token opens the agent routes", async () => {
    const state = join(topicsHome(), "daemon-state.json");
    // Read the path Bun really uses; the preload keeps it away from a live one.
    process.env.TOPICS_HOME = join(root, "home");
    const home = topicsHome();
    expect(home.startsWith(root), `refusing to write ${state}`).toBe(true);
    mkdirSync(home, { recursive: true });
    const values = ["", token, token.toUpperCase(), `Bearer ${token}`, `bearer  ${token}`, `BEARER\t${token}`, `Bearer\u00a0${token}`, `Bearer${token}`, `Bearer ${token} x`, `Bearer ${token.slice(1)}`, `Bearer ${token}a`, `Basic ${token}`, `Bearer ${"0".repeat(64)}`, `Bearer ${token.toUpperCase()}`, `x Bearer ${token}`, ` Bearer ${token} `, "Bearer ", `Bearer ${token}, Bearer ${token}`];
    for (const stored of [token, token.toUpperCase(), "short", "", undefined]) {
      writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: process.pid, port: 1, token: stored, startedAt: 1 }));
      for (const value of values) {
        for (const name of ["authorization", "x-daemon-token", "x-gateway-token"]) {
          let headers: Headers;
          try { headers = new Headers({ [name]: value }); } catch { continue; }
          const sent = { [name]: headers.get(name)! };
          await same("agent_auth.agentAuthOk", () => agentAuthOk(new Request("http://t.test/", { headers })), sent, home);
        }
      }
    }
    delete process.env.TOPICS_HOME;
  });

  test("who signs a write", async () => {
    const home = join(root, "signer");
    mkdirSync(home, { recursive: true });
    const { db, file } = deviceDb("signer");
    db.query("INSERT INTO topics (id, name, session_key) VALUES ('t 1','x','topic:abc'), ('','y','topic:empty')").run();
    for (const key of ["topic:abc", "topic:empty", "topic:other"]) {
      const good = mintSessionToken(home, key);
      const sets: Record<string, string>[] = [
        {}, { "x-topics-action-origin": "interface" }, { "x-topics-action-origin": "Interface" }, { "x-topics-action-origin": "interface, interface" },
        { authorization: "Bearer x" }, { "x-daemon-token": "t" }, { "x-gateway-token": "t" }, { "x-agent-token": "t" }, { authorization: "   " },
        { "x-topics-action-origin": "interface", "x-agent-token": "t" }, { [SESSION_TOKEN_HEADER]: good },
        { "x-topics-action-origin": "interface", [SESSION_TOKEN_HEADER]: "0".repeat(64) }, { [SESSION_TOKEN_HEADER]: good, [SESSION_KEY_HEADER]: encodeURIComponent(key) },
        { [SESSION_TOKEN_HEADER]: "0".repeat(64), [SESSION_KEY_HEADER]: encodeURIComponent(key) }, { [SESSION_TOKEN_HEADER]: good, [SESSION_KEY_HEADER]: "%zz" },
      ];
      for (const set of sets) {
        const headers = Object.fromEntries(Object.entries(set).map(([k, v]) => [k.toLowerCase(), v]));
        const claimed = headers[SESSION_KEY_HEADER.toLowerCase()];
        const sessionKey = claimed === undefined || claimed === "%zz" ? null : decodeURIComponent(claimed);
        const facts = { sessionKey, sessionValid: headers[SESSION_TOKEN_HEADER.toLowerCase()] === good };
        for (const database of [db, null]) {
          await same("request_signer.resolveRequestSigner", () => resolveRequestSigner(new Request("http://t.test/", { headers }), database, home), headers, facts, database ? file : null);
        }
      }
    }
  });
});

describe("person signature", () => {
  const home = join(root, "person");
  /** Where the file store keeps the public key; the store itself is asked, below. */
  const keyFile = join(home, "person-key.pub");
  const NOW = 1_800_000_000_000;
  let db: Database, file: string;

  beforeAll(() => {
    ({ db, file } = deviceDb("person"));
    person(db, "owner-person"); person(db, "guest-person"); owns(db, "owner-person");
    device(db, "own", "owner-person"); device(db, "guest", "guest-person"); device(db, "revoked", "owner-person", 2);
    device(db, "screen", "owner-person"); device(db, "node", "owner-person");
    db.run("INSERT INTO screen_devices VALUES ('screen')"); db.run("INSERT INTO node_devices VALUES ('node')");
    mkdirSync(dirname(keyFile), { recursive: true });
    setRootAnchorForTests(null);
  });

  const raw = (key: KeyObject) => {
    const der = key.export({ format: "der", type: "spki" }) as Buffer;
    return der.subarray(key.asymmetricKeyType === "ed25519" ? -32 : -64).toString("base64");
  };
  const ed = generateKeyPairSync("ed25519");
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  let counter = 0;
  const nonce = () => (++counter).toString(16).padStart(32, "0");

  function signature(privateKey: KeyObject, method: string, target: string, body: string, ts = String(NOW), n = nonce()): string {
    const digest = createHash("sha256").update(body).digest("hex");
    const payload = `v2\n${method}\n${target}\n${digest}\n${ts}\n${n}`;
    return `${ts}.${n}.${sign(privateKey.asymmetricKeyType === "ec" ? "sha256" : null, Buffer.from(payload), privateKey).toString("base64")}`;
  }

  interface Case { method?: string; url?: string; headers: Record<string, string>; body?: string; key: string | null; internal?: boolean; require?: string; twice?: boolean }

  async function check(label: string, c: Case) {
    const url = c.url ?? "http://topics.test/api/x?a=1";
    const method = c.method ?? "POST";
    const body = c.body ?? "{}";
    if (c.key === null) rmSync(keyFile, { force: true });
    else writeFileSync(keyFile, c.key);
    if (c.require) process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = c.require;
    else delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    const make = () => {
      const init = { method, headers: c.headers, body: method === "GET" ? undefined : body };
      return c.internal ? internalRequest(url, init) : new Request(url, init);
    };
    const request = make();
    const bun = [await isVerifiedPerson(request, db, home, NOW), await isVerifiedPerson(request, db, home, NOW), isPersonByInterface(make(), db, home)];
    const identity = (() => {
      try {
        const i = resolveIdentity(db, c.headers.cookie ?? null, false);
        return { device: !!i.device, confined: i.confined, screen: !!i.screen, node: !!i.node };
      } catch { return null; }
    })();
    // The two sides keep their own memory of nonces, so the same header goes to both.
    const rust = ok(await driver.call("person_signature.verify", {
      db: file, method, url: request.url, headers: Object.fromEntries(request.headers), body: method === "GET" ? "" : body,
      key: c.key, internal: !!c.internal, require: c.require ?? null, now: NOW, identity, anchored: false,
    }));
    expect({ label, verdicts: rust }).toEqual({ label, verdicts: bun });
    return bun[0];
  }

  const mark = { "x-topics-action-origin": "interface" };
  const signed = (header: string, more: Record<string, string> = {}) => ({ ...mark, "x-topics-person-signature": header, ...more });

  test("with no key, and the channels that need no signature", async () => {
    expect(await check("mark, no key", { headers: mark, key: null })).toBe(true);
    expect(await check("no mark", { headers: {}, key: null })).toBe(false);
    expect(await check("credential", { headers: { ...mark, "x-daemon-token": "d" }, key: null })).toBe(false);
    expect(await check("required", { headers: mark, key: null, require: "1" })).toBe(false);
    await check("required other", { headers: mark, key: null, require: "true" });
    await check("unusable key file", { headers: mark, key: "not a key" });
    await check("internal", { headers: mark, key: raw(ed.publicKey), internal: true });
    await check("internal without mark", { headers: {}, key: raw(ed.publicKey), internal: true });
    for (const who of ["own", "guest", "revoked", "screen", "node", "unknown", ""]) {
      await check(`device ${who}`, { headers: { ...mark, cookie: `topics_device=${who}` }, key: raw(ed.publicKey) });
      await check(`device ${who} with credential`, { headers: { ...mark, cookie: `topics_device=${who}`, authorization: "Bearer x" }, key: raw(ed.publicKey) });
      await check(`device ${who} without mark`, { headers: { cookie: `topics_device=${who}` }, key: raw(ed.publicKey) });
    }
  });

  test("the signature covers the whole request, once, inside the window", async () => {
    for (const [kind, pair] of [["ed25519", ed], ["p256", ec]] as const) {
      const key = raw(pair.publicKey);
      const good = () => signature(pair.privateKey, "POST", "/api/x?a=1", "{}");
      expect(await check(`${kind} good`, { headers: signed(good()), key }), kind).toBe(true);
      expect(await check(`${kind} mark alone`, { headers: mark, key })).toBe(false);
      for (const [label, header] of [
        ["other body", signature(pair.privateKey, "POST", "/api/x?a=1", "[]")], ["other method", signature(pair.privateKey, "PUT", "/api/x?a=1", "{}")],
        ["other path", signature(pair.privateKey, "POST", "/api/y?a=1", "{}")], ["other query", signature(pair.privateKey, "POST", "/api/x?a=2", "{}")],
        ["late", signature(pair.privateKey, "POST", "/api/x?a=1", "{}", String(NOW - 60_001))], ["early", signature(pair.privateKey, "POST", "/api/x?a=1", "{}", String(NOW + 60_001))],
      ] as const) expect(await check(`${kind} ${label}`, { headers: signed(header), key }), label).toBe(false);
      for (const ts of [String(NOW - 60_000), String(NOW + 60_000), `0${NOW}`, `0000${NOW}`, `+${NOW}`, "1".repeat(17), ""]) {
        await check(`${kind} ts ${ts}`, { headers: signed(signature(pair.privateKey, "POST", "/api/x?a=1", "{}", ts)), key });
      }
      for (const n of ["A".repeat(32), "0".repeat(31), "0".repeat(33), "g".repeat(32), ""]) {
        await check(`${kind} nonce ${n}`, { headers: signed(signature(pair.privateKey, "POST", "/api/x?a=1", "{}", String(NOW), n)), key });
      }
      const [ts, n, sig] = good().split(".") as [string, string, string];
      const bytes = Buffer.from(sig, "base64");
      const variants = [
        sig, `${sig}!`, `!${sig}`, `${sig}=`, sig.replace(/=+$/, ""), sig.replace(/\+/g, "-").replace(/\//g, "_"), `${sig.slice(0, 10)} ${sig.slice(10)}`, `${sig}AAAA`,
        sig.slice(0, -8), "", "=", Buffer.concat([bytes, Buffer.from([0])]).toString("base64"), bytes.subarray(0, -1).toString("base64"),
        ...[0, 1, 3, 4, 5, 33, 40, bytes.length - 1].map((at) => { const b = Buffer.from(bytes); b[at] ^= 0x80; return b.toString("base64"); }),
        Buffer.alloc(64).toString("base64"),
      ];
      for (const [i, v] of variants.entries()) {
        await check(`${kind} variant ${i}`, { headers: signed(`${ts}.${n.slice(0, 28)}${i.toString(16).padStart(4, "0")}.${v}`), key });
        const fresh = good().split(".");
        await check(`${kind} shape ${i}`, { headers: signed(`${fresh[0]}.${fresh[1]}.${v === sig ? fresh[2] : v}`), key });
      }
      for (const [i, header] of [`${good()}.x`, "a.b", `  ${good()}  `, `\u00a0${good()}`, good().replace(".", "..")].entries()) await check(`${kind} header ${i}`, { headers: signed(header), key });
      await check(`${kind} agent with copied signature`, { headers: signed(good(), { "x-daemon-token": "d" }), key });
      await check(`${kind} no mark`, { headers: { "x-topics-person-signature": good() }, key });
      await check(`${kind} another key`, { headers: signed(signature((kind === "p256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519")).privateKey, "POST", "/api/x?a=1", "{}")), key });
      // Replay: the same header on a second request is refused by both.
      const once = good();
      expect(await check(`${kind} first use`, { headers: signed(once), key })).toBe(true);
      expect(await check(`${kind} replay`, { headers: signed(once), key })).toBe(false);
      // A refused signature does not spend its nonce.
      const spare = nonce();
      await check(`${kind} refused`, { headers: signed(signature(pair.privateKey, "POST", "/other", "{}", String(NOW), spare)), key });
      expect(await check(`${kind} same nonce, valid`, { headers: signed(signature(pair.privateKey, "POST", "/api/x?a=1", "{}", String(NOW), spare)), key })).toBe(true);
    }
    for (const url of ["http://topics.test/a%20b?x=%C3%A8&y='\"<>", "http://topics.test/a/../b?", "http://topics.test/é#frag", "http://topics.test"]) {
      const u = new URL(url);
      await check(url, { url, headers: signed(signature(ed.privateKey, "GET", u.pathname + u.search, "")), method: "GET", key: raw(ed.publicKey) });
    }
  }, 60_000);

  test("keys that are not points, and a small-order one, are judged alike", async () => {
    const small = Buffer.alloc(32); small[0] = 1;
    const forged = Buffer.concat([small, Buffer.alloc(32)]).toString("base64");
    // Bun accepts this signature under this key for any payload; see the report.
    expect(await check("small order", { headers: signed(`${NOW}.${nonce()}.${forged}`), key: small.toString("base64") })).toBe(true);
    for (const [i, key] of [Buffer.alloc(32), Buffer.alloc(32, 0xff), randomBytes(32), randomBytes(32), randomBytes(64), Buffer.alloc(64), Buffer.alloc(31), Buffer.alloc(33)].entries()) {
      await check(`odd key ${i}`, { headers: signed(`${NOW}.${nonce()}.${forged}`), key: key.toString("base64") });
    }
  });

  test("enrolling and replacing the key", async () => {
    const next = raw(generateKeyPairSync("ed25519").publicKey);
    const replace = (privateKey: KeyObject, key: string, ts = NOW, n = nonce()) =>
      `${ts}.${n}.${sign(privateKey.asymmetricKeyType === "ec" ? "sha256" : null, Buffer.from(`enroll\n${key}\n${ts}\n${n}`), privateKey).toString("base64")}`;
    const codeEnv = await import("../../../server/lib/person-key-code");
    const run = async (label: string, current: string | null, publicKey: unknown, signatureHeader: unknown = null) => {
      if (current === null) rmSync(keyFile, { force: true });
      else writeFileSync(keyFile, current);
      const bun = JSON.parse(JSON.stringify(await enrollPersonKey(home, publicKey, signatureHeader, "wrong", NOW)));
      const rust = ok(await driver.call("person_signature.enroll", { publicKey, replaceSignature: signatureHeader, code: "wrong", now: NOW, key: current, anchored: false, codeChannel: codeEnv.codeChannelConfigured() }));
      expect({ label, outcome: rust.outcome }).toEqual({ label, outcome: bun });
      expect({ label, writes: rust.log.length }).toEqual({ label, writes: bun.ok && bun.replaced !== undefined && (current?.trim() !== String(publicKey).trim()) ? 1 : 0 });
    };
    await run("first key", null, raw(ed.publicKey));
    await run("same key", raw(ed.publicKey), ` ${raw(ed.publicKey)}\n`);
    await run("replace unsigned", raw(ed.publicKey), next);
    await run("replace signed", raw(ed.publicKey), next, replace(ed.privateKey, next));
    await run("replace signed by another", raw(ed.publicKey), next, replace(generateKeyPairSync("ed25519").privateKey, next));
    await run("replace stale", raw(ed.publicKey), next, replace(ed.privateKey, next, NOW - 60_001));
    await run("replace for another key", raw(ed.publicKey), next, replace(ed.privateKey, raw(ec.publicKey)));
    await run("replace p256", raw(ec.publicKey), next, replace(ec.privateKey, next));
    const used = replace(ed.privateKey, next);
    await run("replace once", raw(ed.publicKey), next, used);
    await run("replace replayed", raw(ed.publicKey), next, used);
    for (const bad of [null, 3, "", "abc", "A".repeat(44) + "A".repeat(4), Buffer.alloc(64).toString("base64"), Buffer.alloc(33).toString("base64")]) await run(`bad key ${bad}`, null, bad);
    for (const header of [3, "", "a.b.c", `${NOW}.${"0".repeat(32)}.`]) await run(`bad replace ${header}`, raw(ed.publicKey), next, header);
  });

  test("behind the root anchor: only the phone's passkey and the enclave key", async () => {
    const dir = join(root, "anchor");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const anchor = join(dir, "person-key.pub");
    setRootAnchorForTests(anchor);
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    try {
      const phone = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const rpId = "phone.example.test";
      const credential = Buffer.from("credential-one").toString("base64url");
      writeFileSync(join(dir, "person-passkeys"), `${credential}:${(phone.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64url")}:${rpId}\n`, { mode: 0o644 });
      const sha = (d: string | Uint8Array) => createHash("sha256").update(d).digest();
      const passkey = (over: string, ts = String(NOW), n = nonce()) => {
        const payload = `v2\nPOST\n${over}\n${sha("{}").toString("hex")}\n${ts}\n${n}`;
        const auth = Buffer.concat([sha(rpId), Buffer.from([0x05]), Buffer.alloc(4)]);
        const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: sha(payload).toString("base64url"), origin: `https://${rpId}` }));
        const sig = sign("sha256", Buffer.concat([auth, sha(client)]), phone.privateKey);
        return { header: [ts, n, credential, auth.toString("base64url"), client.toString("base64url"), sig.toString("base64url")].join("."), payload };
      };
      const run = async (label: string, headers: Record<string, string>, payload: string | null = null) => {
        const make = () => new Request("http://topics.test/api/x?a=1", { method: "POST", headers, body: "{}" });
        const request = make();
        const bun = [await isVerifiedPerson(request, db, home, NOW), await isVerifiedPerson(request, db, home, NOW), isPersonByInterface(make(), db, home)];
        const stored = (() => { try { const k = readFileSync(anchor, "utf8").trim(); return Buffer.from(k, "base64").length === 64 ? k : null; } catch { return null; } })();
        const rust = ok(await driver.call("person_signature.verify", {
          db: file, method: "POST", url: request.url, headers: Object.fromEntries(request.headers), body: "{}",
          key: stored, now: NOW, anchored: true, passkeyPayload: payload, identity: { device: true, confined: false, screen: false, node: false },
        }));
        expect({ label, verdicts: rust }).toEqual({ label, verdicts: bun });
        return bun[0];
      };
      rmSync(anchor, { force: true });
      expect(await run("owner cookie only", { ...mark, cookie: "topics_device=own" })).toBe(false);
      expect(await run("no key refuses", mark)).toBe(false);
      const good = passkey("/api/x?a=1");
      expect(await run("passkey", { ...mark, "x-topics-passkey": good.header }, good.payload)).toBe(true);
      expect(await run("passkey replay", { ...mark, "x-topics-passkey": good.header }, good.payload)).toBe(false);
      const other = passkey("/api/y");
      expect(await run("passkey for another path", { ...mark, "x-topics-passkey": other.header }, other.payload)).toBe(false);
      for (const [label, p] of [["bad nonce", passkey("/api/x?a=1", String(NOW), "Z".repeat(32))], ["bad time", passkey("/api/x?a=1", `+${NOW}`)], ["stale", passkey("/api/x?a=1", String(NOW - 61_000))]] as const) {
        const verdict = await run(label, { ...mark, "x-topics-passkey": p.header }, label === "stale" ? null : p.payload);
        expect(verdict).toBe(false);
      }
      writeFileSync(anchor, raw(ec.publicKey), { mode: 0o644 });
      expect(await run("enclave key", signed(signature(ec.privateKey, "POST", "/api/x?a=1", "{}")))).toBe(true);
      writeFileSync(anchor, raw(ed.publicKey), { mode: 0o644 });
      expect(await run("software key", signed(signature(ed.privateKey, "POST", "/api/x?a=1", "{}")))).toBe(false);

      // Enrolling behind the anchor.
      const next = raw(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey);
      const enroll = async (label: string, publicKey: string, approved: boolean, installs: boolean) => {
        rmSync(anchor, { force: true });
        resetPersonKeyApprovalForTests();
        if (approved) approvePersonKey(keyFingerprint(publicKey), NOW);
        setRootInstallerForTests(async () => { if (!installs) throw new Error("not confirmed"); });
        const bun = JSON.parse(JSON.stringify(await enrollPersonKey(home, publicKey, null, undefined, NOW)));
        const rust = ok(await driver.call("person_signature.enroll", { publicKey, now: NOW, key: null, anchored: true, approved, writeFails: !installs }));
        expect({ label, outcome: rust.outcome }).toEqual({ label, outcome: bun });
        return rust;
      };
      await enroll("software curve", raw(ed.publicKey), true, true);
      const asked = await enroll("not approved", next, false, true);
      expect(asked.log).toEqual([["announce", keyFingerprint(next)]]);
      await enroll("approved, no prompt", next, true, false);
      await enroll("approved and confirmed", next, true, true);
    } finally {
      setRootAnchorForTests(null);
      trustFileOwnerForTests(null);
      setRootInstallerForTests(null);
    }
  });

  test("the refusal body", async () => {
    delete process.env.TOPICS_RELAY_URL;
    for (const what of ["Approving", ""]) await same("person_signature.personOnlyBody", () => personOnlyBody(what), what, null);
  });
});

describe("front channel", () => {
  test("the channel headers are believed with the secret of this boot only", async () => {
    const claim = (secret: string) => [["x-topics-front", secret], ["x-topics-front-peer", "192.168.1.9"], ["x-topics-front-via", "tunnel"], ["x-topics-front-scheme", "https"]];
    const url = "http://topics.local/__front/ping";
    const requests: Array<{ url: string; method?: string; headers: string[][]; body?: string }> = [];
    for (const secret of ["$SECRET", "$STALE", "", "0".repeat(64), "$SECRET ", "$SECRETx"]) {
      requests.push({ url, headers: claim(secret) }, { url, headers: [["x-topics-front", secret]] });
      requests.push({ url: "http://topics.local/__front/gate", headers: [["x-topics-front", secret]] });
      requests.push({ url: "http://topics.local/__front/gate", headers: claim(secret) });
      requests.push({ url: "http://topics.local/api?x=/__front/gate", headers: [["x-topics-front", secret]] });
      for (const body of ['{"type":"x"}', "[]", "null", "5", "{", "", '"s"', '{"a":1e999}']) requests.push({ url: "http://topics.local/__front/publish", method: "POST", headers: [["x-topics-front", secret]], body });
      requests.push({ url: "http://topics.local/__front/publish", headers: [["x-topics-front", secret]] });
      requests.push({ url: "http://topics.local/__front/publish", method: "POST", headers: claim(secret), body: "{}" });
      for (const verdict of ['{"role":"owner"}', "null", "{broken", "5"]) requests.push({ url, headers: [...claim(secret), ["x-topics-front-gate", verdict]] });
    }
    requests.push({ url, headers: [["x-topics-front-peer", "1.1.1.1"], ["x-topics-front-gate", "{}"]] });
    requests.push({ url, headers: [...claim("$SECRET"), ["x-topics-front-peer", "1.1.1.1"]] });
    requests.push({ url, headers: [...claim("$SECRET"), ["X-Topics-Front", "$SECRET"]] });
    requests.push({ url, headers: [["x-topics-front", "$SECRET"], ["x-topics-front-scheme", "https"]] });

    // "open" twice, so there is a stale secret; then the same requests with the channel closed.
    const steps: any[] = [{ headers: claim("") , url }, { do: "open" }, { do: "open" }, ...requests, { do: "close" }, ...requests];
    const rust = ok(await driver.call("front_channel.scenario", { env: {}, steps }));

    let secret = "", stale = "", at = 1;
    closeChannel();
    const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
    for (const step of steps) {
      if (step.do === "open") { stale = secret; secret = openChannel(); continue; }
      if (step.do === "close") { closeChannel(); continue; }
      const headers = new Headers();
      for (const [n, v] of step.headers) headers.append(n, v.replace("$SECRET", secret).replace("$STALE", stale));
      const make = () => new Request(step.url, { method: step.method ?? "GET", headers, body: step.method === "POST" ? (step.body ?? "") : undefined });
      let frame: unknown = null;
      const answered = answerFrontPublish(make(), (f) => { frame = f; });
      const publish = answered ? [(await answered).status, frame] : null;
      const gateAnswer = answerFrontGate(make(), () => ({ enabled: true, db: "", stateFile: "", authOff: false, allowedOrigins: "" })) !== null;
      const ping = answerFrontPing(make()) !== null;
      const req = make();
      adoptFrontCaller(req);
      const expected = {
        publish: JSON.parse(JSON.stringify(publish)), gate: gateAnswer, ping, peer: peerAddress(loopback, req), tunnel: isViaTunnel(req),
        scheme: publicUrl(req).protocol.slice(0, -1), verdict: frontVerdict(req),
        left: ["x-topics-front", "x-topics-front-peer", "x-topics-front-gate"].map((n) => req.headers.has(n)),
      };
      expect({ step, ...rust[at] }).toEqual({ step, ...expected });
      at++;
    }
    closeChannel();
  }, 60_000);

  test("the environment is read once and removed", async () => {
    const module = resolve(import.meta.dir, "../../../server/lib/front-channel");
    const script = `const m = await import(${JSON.stringify(module)}); console.log(JSON.stringify({ port: m.frontPublicPort(), left: Object.keys(process.env).filter((k) => k.startsWith("TOPICS_FRONT")) }))`;
    for (const env of [{}, { TOPICS_FRONT_SECRET: "s" }, { TOPICS_FRONT_PUBLIC_PORT: "3000" }, { TOPICS_FRONT_SECRET: "", TOPICS_FRONT_PUBLIC_PORT: "1" }, ...["3000", "", "abc", "1.5", "0x50", "8e1", " 80 ", "-5"].map((p) => ({ TOPICS_FRONT_SECRET: "s", TOPICS_FRONT_PUBLIC_PORT: p }))]) {
      const run = spawnSync(process.execPath, ["-e", script], { env: { PATH: process.env.PATH!, HOME: root, ...env }, encoding: "utf8" });
      const bun = JSON.parse(run.stdout.trim());
      const rust = ok(await driver.call("front_channel.scenario", { env, steps: [] }))[0];
      expect({ env, port: rust.port, left: Object.keys(rust.left) }).toEqual({ env, ...bun });
    }
  }, 60_000);
});

describe("outbound gate", () => {
  test("what reads as a yes, and which row is waiting", async () => {
    const replies = ["Conferma", " conferma ", "CONFERMA\n", "\u00a0Conferma\ufeff", "Conferma.", "Confermo", "Annulla", "ok", "si", "", "Ｃonferma", "Con\u200bferma", "Conferma\u0085", 1, null, true, ["Conferma"], { a: "Conferma" }];
    for (const r of replies) {
      await same("outbound_gate.isConfirmReply", () => gate.isConfirmReply(r), r);
      for (const answers of [r, { q: r }, [r], { q: "no", z: r }]) await same("outbound_gate.answersConfirm", () => gate.answersConfirm(answers), answers);
    }
    const names = ["mcp__topics__send_mail", "send_mail", "mcp__other__send_mail", "my_send_mail", "x__my_send_mail", "mcp__topics__google_call", "google_call", "__send_mail", "", "mcp__topics__send_mails", 3, null];
    for (const n of names) await same("outbound_gate.isOutboundConfirmationTool", () => gate.isOutboundConfirmationTool(n), n);
    const call = (id: unknown, name: unknown, status?: unknown) => ({ id, name, status });
    const columns = [
      null, "", "x", "{}", "[]", "[null,3,\"a\"]", JSON.stringify([call("1", "send_mail", "running")]), JSON.stringify([call("1", "send_mail", "done")]),
      JSON.stringify([call("1", "send_mail", "running"), call("2", "send_mail", "waiting_for_input")]), JSON.stringify([call("1", "send_mail"), call("", "send_mail")]),
      JSON.stringify([call(5, "send_mail"), call("3", "other", "running")]), JSON.stringify([call("4", "send_mail", 7)]), JSON.stringify([call("5", "send_mail", "pending")]),
      JSON.stringify([{ kind: "tool", toolCall: call("6", "mcp__topics__send_mail", "running") }, { kind: "text" }]), JSON.stringify([{ kind: "tool", toolCall: null, id: "7", name: "send_mail" }]),
      JSON.stringify([{ kind: "tool", toolCall: "s" }]), '[{"id":"8","name":"send_mail","n":1e999}]',
    ];
    for (const blocks of columns) {
      for (const tool_calls of columns) {
        for (const row of [{ blocks, tool_calls }, { id: "r1", blocks, tool_calls }]) await same("outbound_gate.findWaitingToolRow", () => gate.findWaitingToolRow(row, "mcp__topics__send_mail"), row, "mcp__topics__send_mail");
      }
    }
    await same("outbound_gate.findWaitingToolRow", () => gate.findWaitingToolRow(null, "x"), null, "x");
  }, 60_000);

  test("legs, answers and the hold, against the same script", async () => {
    const request = (more: Record<string, unknown> = {}) => ({ sessionKey: "s1", toolName: "mcp__topics__send_mail", header: "Mail", summary: "Send one mail.", digest: "abcd", legMs: 150, ...more });
    const question = gate.confirmQuestion("Send one mail.", "abcd");
    const key = gate.confirmKey("abcd");
    const row = (status = "running") => ({ id: "r1", tool_calls: JSON.stringify([{ id: "c1", name: "send_mail", status }]), blocks: null });
    const routed = (more: Record<string, unknown> = {}) => ({ taskId: "t", projectId: "p", shown: true, askId: "a1", created: true, ...more });
    const yes = { answers: { [key]: "Conferma" } };
    // The messages are the ones the rendez-vous itself writes.
    const timeout = { code: "timeout", message: "ask_user_question: poll leg expired" };
    const one = (more: Record<string, unknown>) => [{ request: request(), card: "t", routed: routed(), rows: [row()], wait: yes, ...more }];
    const scenarios: Record<string, unknown>[][] = [
      one({}), one({ wait: { answers: { [question]: " CONFERMA " } } }), one({ wait: { answers: { [key]: "Annulla" } } }), one({ wait: { answers: { [key]: "  maybe " } } }),
      one({ wait: { answers: { [gate.confirmKey("9999")]: "Conferma" } } }), one({ wait: { answers: {} } }), one({ wait: { answers: { [key]: ["Conferma"] } } }),
      one({ wait: { answers: { [key]: null, [question]: "Conferma" } } }), one({ wait: { answers: { [key]: 1, [question]: "Conferma" } } }),
      one({ wait: { code: "cancelled", message: "ask_user_question: cancelled by the person" } }), one({ wait: { code: "superseded", message: "ask_user_question: superseded by a newer question" } }), one({ wait: timeout }),
      one({ unattended: true }), one({ card: null, routed: null }), one({ card: null, routed: null, rows: [] }), one({ cardThrows: true, routed: null }),
      one({ routed: routed({ created: false }) }), one({ routed: routed({ shown: false, busy: { sessionKey: "o", askedAt: 1 } }) }), one({ routed: routed({ askId: undefined }) }),
      one({ routed: routed({ shown: false }) }), one({ routed: routed({ shown: false }), rows: [] }), one({ routeThrows: true }), one({ routeThrows: true, rows: [] }),
      one({ rows: [] }), one({ rows: [row("waiting_for_input")] }), one({ rows: [row("done")], routed: null }), one({ card: null, routed: null, rows: [null, null, row()] }),
      one({ paintThrows: true }), [{ request: request({ hold: "forged" }), card: "t", routed: null, rows: [] }],
      // Two legs, a second request in between, the lease, and another session.
      [
        { request: request(), card: "t", routed: routed(), rows: [row()], wait: timeout, now: 1000 },
        { holdOf: "s1", now: 1000 }, { holdOf: "s2", now: 1000 },
        { request: request({ sessionKey: "s2" }), card: "t", routed: routed(), rows: [row()], wait: yes, now: 1001 },
        { request: request({ hold: "forged" }), card: "t", routed: routed(), rows: [row()], wait: yes, now: 1002 },
        { request: request({ hold: "" }), card: "t", routed: routed(), rows: [row()], wait: yes, now: 1003 },
        { request: request({ hold: "@0" }), card: "t", routed: routed({ created: false }), rows: [row()], wait: timeout, now: 2000 },
        { request: request({ hold: "@0" }), card: "t", routed: routed({ created: false }), rows: [row()], wait: yes, now: 3000 },
        { holdOf: "s1", now: 3000 },
        { request: request(), card: "t", routed: routed({ askId: "a2" }), rows: [row()], wait: yes, now: 3001 },
      ],
      [
        { request: request(), card: "t", routed: routed(), rows: [row()], wait: timeout, now: 1000 },
        { request: request({ sessionKey: "s2" }), card: "t", routed: routed({ askId: "a9" }), rows: [row()], wait: yes, now: 1000 + 30_150 - 1 },
        { request: request({ sessionKey: "s2" }), card: "t", routed: routed({ askId: "a9" }), rows: [row()], wait: timeout, now: 1000 + 30_150 },
        { holdOf: "s1", now: 1000 + 30_150 },
        // The lapsed token does not take the card back, and an id it did not create is not its own.
        { request: request({ hold: "@0" }), card: "t", routed: routed({ created: false, askId: "a9" }), rows: [row()], wait: yes, now: 1000 + 30_200 },
      ],
      // Each yes covers one message: the next one asks again.
      [{ request: request(), card: "t", routed: routed(), rows: [row()], wait: yes, now: 1 }, { request: request({ digest: "beef" }), card: "t", routed: routed({ askId: "a2" }), rows: [row()], wait: yes, now: 2 }],
      // A refused or thrown leg releases the card.
      [...one({ paintThrows: true }), ...one({})], [...one({ rows: [], routed: null }), ...one({})],
    ];
    const run = spawnSync(process.execPath, [join(import.meta.dir, "g3-outbound-bun.ts")], { input: JSON.stringify(scenarios), encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const bun = JSON.parse(run.stdout);
    for (const [i, scenario] of scenarios.entries()) {
      const rust = ok(await driver.call("outbound_gate.scenario", scenario));
      expect({ i, scenario, answers: rust }).toEqual({ i, scenario, answers: bun[i] });
    }
    // The fakes did something: the first is granted, the unattended one never asked.
    expect(bun[0][0].outcome).toEqual({ state: "granted" });
    expect(bun[12][0].trace).toEqual([]);
  }, 60_000);
});

describe("texts and small modules", () => {
  test("ask classes and the restart refusal", async () => {
    const raws = ["visual", " MONEY\n", "Decision\ufeff", "technical", "system", "nope", "", 1, null, ["visual"]];
    for (const r of raws) await same("ask_class.parseAskClass", () => askClass.parseAskClass(r), r);
    for (const c of askClass.ASK_CLASSES) await same("ask_class.askClassNeedsPerson", () => askClass.askClassNeedsPerson(c), c);
    const lists = ["", "visual,money", " visual , visual,x", '["visual","money","x"]', '["visual",1e999]', '["visual",', '{"a":1}', "[]", "[1,null]", '  ["public"]  ', ["people", "PEOPLE", 3], 5, null, {}];
    for (const l of lists) {
      await same("ask_class.parseReservedAskClasses", () => askClass.parseReservedAskClasses(l), l);
      for (const ask of ["q?", " ", "", null]) for (const cls of ["money", "x", null]) {
        await same("ask_class.askClassRefusal", () => askClass.askClassRefusal(ask, cls, askClass.parseReservedAskClasses(l)), ask, cls, l);
      }
    }
    const texts = ["ok to restart?", "RIAVVIO il server", "restart the router", "riavvia il Mac", "reboot-pc", "restarted", "unrestart", "èrestart", "restarté", "relaunch_it", "wi-fi restart", "rilancio", "restart the machineé", null, 3];
    for (const t of texts) await same("ask_class.restartAskRefusal", () => askClass.restartAskRefusal(t), t);
  });

  test("ask images", async () => {
    const refs = [" /m/a b.png ", "file:///C:/x.png", "file:///tmp/a%20b.png", "file://%zz", "file://%", "file://%C3%A9", "file://%C3", "file://%ED%A0%80", "file://%C0%AF", "/api/media?path=%2Fm%2Fx.png", "/api/media?a=1&path=%2Fm&b=2#c", "/api/media?xpath=a", "/api/media?a=1\n&path=b", "/api/media?path=", "http://h/api/media?path=a%GG", "x"];
    for (const r of refs) await same("ask_images.askImagePath", () => askImages.askImagePath(r), r);
    const raws = [null, "a", [" a ", "", 3, "b", "c", "d", "e"], [], {}, " x "];
    for (const r of raws) { await same("ask_images.cleanImageRefs", () => askImages.cleanImageRefs(r), r); await same("ask_images.cleanImageRef", () => askImages.cleanImageRef(r), r); }
    const questions = [{ images: ["a", "", "b"], options: ["x", { image: "a" }, { image: "c" }, { image: "" }, {}] }, { options: [{ image: "d" }] }, {}];
    await same("ask_images.questionImageRefs", () => askImages.questionImageRefs(questions), questions);
    const texts = ["see the photo", "le foto?", "due fotografie", "fotografo", "screenshot.png", "a screenshot.", "/x/photo", "photo/x", "my-photo", "`photo`", "```\nphoto\n``` no", "https://h/a photo", "xhttps://h/ photo", "PHOTOS", "éphoto", "photoé", "schermate", "scatti!", "immagini.", "images.ſ", "images. x", "IMAGES", "pictureſ"];
    for (const t of texts) await same("ask_images.talksAboutPictures", () => askImages.talksAboutPictures([t]), [t]);
    for (const t of words(7, ["photo", "foto", "grafie", "s", " ", ".", "/", "-", "_", "`", "png", "é", "1", "https://", "```", "\n"], 400, 7)) await same("ask_images.talksAboutPictures", () => askImages.talksAboutPictures([t, 3]), [t, 3]);
  });

  test("chunks", async () => {
    const texts = ["", "a", "é".repeat(100_000), "x".repeat(192 * 1024), "😀".repeat(60_000)];
    for (const t of texts) await same("browser_ws_chunks.chunkText", () => chunkText(t, "id"), t, "id");
    for (const events of [[], [{ type: 1, data: "s" }], [{ big: "é".repeat(150_000) }]]) await same("browser_ws_chunks.hostEventFrames", () => hostEventFrames(events, "e"), events, "e");
    const c = (index: unknown, total: unknown, data: unknown = "YWI=", id: unknown = "i") => ({ id, index, total, data });
    const max = Math.ceil(12 * 1024 * 1024 / (192 * 1024));
    const sequences = [
      [c(0, 1)], [c(1, 2, "Yg=="), c(0, 2, "77u/YQ==")], [c(0, 2), c(0, 2), c(1, 2)], [c(0, 2), c(1, 3), c(1, 2)], [c(0, 2), c(0, 2, "YWI=", "j"), c(1, 2)],
      [c(0, 2), c(1, 2, "!!!"), c(1, 2)], [c(0, 2), c(0.5, 2), c(1, 2)], [c(-1, 1), c(1, 1), c(0, 0), c(0, max + 1), c(0, max)], [c(0, "1"), c("0", 1), c(0, 1, 3), c(0, 1, "YWI=", 3)],
      [c(0, 1, "YWI=", "x".repeat(101))], [c(0, 1, "A".repeat(262_149))], [c(0, 1, "A".repeat(262_148))], [c(0, 2, ""), c(0, 2, ""), c(1, 2, "")], [c(0, 2, ""), c(1, 2, "")], [{}, 3, "s"],
    ];
    for (const s of sequences) {
      await same("browser_ws_chunks.assemble", () => { const a = new BrowserWsChunkAssembler(); return s.map((x) => a.add(x as never)); }, s);
    }
  });

  test("channel icon and slowdown line", async () => {
    for (const icon of ["Discord", "WhatsApp", "Telegram", "discord", "toString", "__proto__", "", null]) await same("channel_origin.channelKindOfIcon", () => channelKindOfIcon(icon), icon);
    for (const f of [0, 1, 1.04, 1.05, 1.25, 2.45, 2.5, 3, 3.01, 99, -2]) {
      await same("gate_slowdown.clampSlowdown", () => slow.clampSlowdown(f), f);
      await same("gate_slowdown.gateSlowdownLine", () => slow.gateSlowdownLine(f, "load"), f, "load");
    }
    for (const t of ["[slot] slower x2.5: a", "x [slot] slower x9", "[slot] slower x", "[slot] slower x.5", "[slot] slower x١", `[slot] slower x${"9".repeat(400)}`, "[slot] slower x1.25", ""]) await same("gate_slowdown.parseGateSlowdown", () => slow.parseGateSlowdown(t), t);
  });

  test("card texts", async () => {
    const note = async (name: keyof typeof copy, ...args: unknown[]) => same("person_copy.note", () => (copy[name] as (...a: any[]) => unknown)(...args), name, args);
    for (const t of ["", "  Title  ", "x".repeat(80), "é".repeat(61)]) await note("duplicatePreviewNote", t);
    for (const n of ["n1", ""]) {
      await note("runsOnNodeNote", n); await note("nodeKeepsOldCopyNote", n);
      for (const reason of [null, "", "why"]) { await note("noBranchRequeueNote", n, reason); for (const planted of [true, false]) await note("branchFromNodeNote", n, planted, reason); }
    }
    for (const fixed of ["ciNoVerdictNote", "ciNoVerdictLandNote", "alreadyOnMainNote", "autoLandedNote", "deliveryNotOnBranchNote", "sessionChangedNote", "nodeBaseMissingReason", "nodeBranchCreateFailedReason"] as const) await note(fixed);
    for (const b of [true, false]) { await note("realignedMeasuredNote", b); await note("staleChecksNote", b); }
    for (const n of [0, 1, 2]) await note("addedAfterDeliveryNote", n);
    for (const s of [[], ["a"], ["a", { name: "b", why: "w" }]]) await note("checksSummaryGreen", s);
    for (const said of [null, "", "a CI"]) {
      for (const streak of [1, 2]) await note("waitNote", said, 5, streak);
      for (const ms of [0, 29_999, 30_000, 90_000, 3_599_999, 3_600_000, 5_400_000, 9_000_000]) for (const streak of [1, 3]) await note("waitedOutNote", streak, ms, said);
    }
    const fixed = ["deadbeef", "abc1234", "1234567", "abcdefg", "fix 0a1b2c3 done", "édeadbeef", "see /home/x/y", "~/a", "C:\\x", "a/b/c", " /one", "«/a/b»", "2026-01-02T03:04", "2026-01-02 03:04", "`a_b`", "`f(x)`", "`git push`", "`gitx`", "`plain`", "clean text"];
    for (const t of [...fixed, ...words(8, ["a", "1", "f", "g", "_", "/", "~", "`", "(", ")", " ", ":", "-", "T", "git", "é", "\\", "C", "\u00a0", "0000", "-01-02 03:04"], 700, 10)]) await note("humanTextViolations", t);
  }, 60_000);

  test("presence phrases", async () => {
    for (const openSessions of [0, 1, 4]) for (const workingSessions of [0, 1, 2]) for (const activeTasks of [0, 1, 3]) {
      for (const [externalSessions, externalWorking] of [[undefined, undefined], [0, 0], [1, 0], [3, 2], [1, 1], [undefined, 2]]) {
        for (const focusProject of [null, "", "p"]) {
          const counts = JSON.parse(JSON.stringify({ openSessions, workingSessions, activeTasks, focusProject, externalSessions, externalWorking }));
          for (const lang of ["it", "en", "auto"] as const) await same("presence_phrase.presenceLines", () => ({ lines: presenceLines(counts, lang), summary: presenceSummary(counts, lang) }), counts, lang);
        }
      }
    }
  }, 60_000);
});
