/**
 * The services area of the crate against the TypeScript it translates, on the
 * same inputs. Build first: cargo build --release --bin driver_services.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ipv4ToInt, ipv6Groups } from "../../server/lib/ipv6";
import { checkEndpointUrl, fetchCheckedEndpoint, isForbiddenEndpointIpv4, isForbiddenEndpointIpv6 } from "../../server/lib/private-endpoint-url";
import { domResourceToken, isViewerUnreachableHost, rewriteDomEventResources } from "../../server/lib/dom-resource-rewrite";
import { htmlToMarkdown } from "../../server/lib/html-to-markdown";
import { egressProxyEnv, interleaveFamilies, parseConnectTarget, startEgressProxy } from "../../server/lib/egress-proxy";
import { createDomHostRegistry, parseHostFrame } from "../../server/lib/native-dom-host";
import { isInterfaceRequest, knownTopicId, resolveCreatedBy, resolveCreatedSource } from "../../server/lib/created-by";
import { allWideRows } from "../../server/lib/wide-rows";
import { readApiProviderKey, saveApiProviderKey } from "../../server/services/api-provider-credentials";
import * as endpoints from "../../server/services/direct-endpoint-store";
import { validateDirectEndpoint } from "../../shared/direct-endpoints";
import { channelPlaceOf, readChannelPlaces, readChannelPlacesById } from "../../server/services/channel-place";
import { loadFamilyRows } from "../../server/services/project-family-rows";
import { listDelegatedSightApprovals, sightDelegationFor } from "../../server/services/sight-ok-delegation";
import { probeUrl } from "../../server/services/url-probe-cache";
import { createBilledFreeGateVerifier, freeGatePrompt, parseFreeGateAnswer, runFreeGate } from "../../server/services/free-gate";
import { freeGateOutcome, isFreeTaskModel } from "../../shared/free-models";
import { pushMainToOrigin } from "../../server/services/main-on-origin";
import { workRefRefusal, workRefRefusalForBranch } from "../../server/services/work-ref-gate";
import * as bridge from "../../server/services/mac-bridge";

const DRIVER = process.env.TOPICS_AGENTS_SERVICES_DRIVER ?? join(import.meta.dir, "target/release/driver_services");
if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-agents-around/Cargo.toml`);

const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
const waiting: Array<(line: string) => void> = [];
// Split on "\n" only: `readline` also cuts at U+2028, which JSON leaves raw.
let pending = "";
child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
  const lines = (pending + chunk).split("\n");
  pending = lines.pop()!;
  for (const line of lines) waiting.shift()?.(line);
});
function rust(fn: string, args: object = {}): Promise<any> {
  return new Promise((done, fail) => {
    waiting.push((line) => {
      const reply = JSON.parse(line);
      "err" in reply ? fail(new Error(reply.err)) : done(reply.ok);
    });
    child.stdin!.write(`${JSON.stringify({ fn, ...args })}\n`);
  });
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "agents-services-parity-")));
afterAll(() => {
  child.stdin!.end();
  rmSync(root, { recursive: true, force: true });
});
const dir = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null));
const same = async (fn: string, args: object, expected: unknown) => expect([args, await rust(fn, args)]).toEqual([args, clean(expected)]);
const errorOf = async (run: () => unknown) => {
  try {
    await run();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

/** Deterministic pseudo-random text made of the pieces a parser cares about. */
function* soup(pieces: string[], count: number, length: number) {
  let seed = 7;
  const next = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 8) % n;
  for (let i = 0; i < count; i++) yield Array.from({ length: 1 + next(length) }, () => pieces[next(pieces.length)]).join("");
}

describe("addresses", () => {
  test("ipv4 and ipv6", async () => {
    const four = ["1.2.3.4", "0.0.0.0", "255.255.255.255", "256.1.1.1", "01.1.1.1", "1..2.3", "1.2.3", " 1.2.3.4", "1e2.1.1.1", "+5.1.1.1", "169.254.1.1", "224.0.0.1", "240.0.0.1", "a.b.c.d", "1.2.3.-0"];
    const six = ["::", "::1", "[fe80::1]", "ff02::1", "::ffff:169.254.169.254", "::FFFF:7f00:1", "1:2:3:4:5:6:7:8", "1::2::3", "1:2", "::ffff:999.1.1.1", "fc00::1", "g::", "12345::", ""];
    for (const ip of [...four, ...soup(["1", "25", ".", "0", "x", " "], 300, 9)]) {
      await same("ipv4ToInt", { ip }, ipv4ToInt(ip));
      await same("forbidden4", { ip }, isForbiddenEndpointIpv4(ip));
    }
    for (const ip of [...six, ...soup(["f", "fe80", ":", "::", "1.2.3.4", "0", "[", "]"], 300, 9)]) {
      await same("ipv6Groups", { ip }, ipv6Groups(ip));
      await same("forbidden6", { ip }, isForbiddenEndpointIpv6(ip));
    }
  });

  const names = { "lan.box": [["192.168.1.9", 4]], "meta.box": [["10.0.0.1", 4], ["169.254.169.254", 4]], "six.box": [["fe80::1", 6]], empty: [] as [string, number][], other: [["10.0.0.2", 4]] } as Record<string, (string | number)[][]>;
  const resolver = async (host: string) => {
    if (!(host in names)) throw new Error("ENOTFOUND");
    return names[host]!.map((a) => ({ address: a[0] as string, family: a[1] as number }));
  };

  test("endpoint urls", async () => {
    for (const url of ["http://lan.box/v1", "https://LAN.box:8443/v1?a=1#b", "http://meta.box", "http://six.box", "http://empty", "http://nowhere", "ftp://lan.box", "nope", "", "http://u@lan.box", "http://:p@lan.box", "http://127.1", "http://0x7f.0.0.1/", "http://169.254.169.254", "http://[::ffff:169.254.169.254]/", "http://[::1]:80", "http://0.0.0.0", "http://2130706433/", "http://bücher.example"]) {
      const v = await checkEndpointUrl(url, resolver);
      await same("checkEndpointUrl", { url, names }, v.ok ? { ok: true, url: v.url.toString() } : v);
    }
  });

  test("redirects", async () => {
    const headers = [["Authorization", "Bearer t"], ["Cookie", "c"], ["x-keep", "1"]];
    const cases: [number, string | null][][] = [
      [[200, null]],
      [[302, null]],
      [[301, "/next"], [200, null]],
      [[307, "http://other/x"], [302, "http://lan.box/back"], [204, null]],
      [[302, "http://169.254.169.254/"]],
      [[302, "file:///etc/passwd"]],
      Array.from({ length: 7 }, () => [302, "again"] as [number, string]),
    ];
    for (const hops of cases) {
      const seen: unknown[] = [];
      let result: unknown;
      const doFetch = async (url: string, init: RequestInit) => {
        const hop = hops[seen.length]!;
        seen.push([url, [...new Headers(init.headers).keys()].sort()]);
        return new Response(null, { status: hop[0], headers: hop[1] ? { location: hop[1] } : {} });
      };
      try {
        result = (await fetchCheckedEndpoint("http://lan.box/start", { headers: headers as [string, string][] }, resolver, doFetch as typeof fetch)).status;
      } catch (e) {
        result = (e as Error).message;
      }
      await same("fetchChecked", { url: "http://lan.box/start", names, headers, hops }, { result, seen });
    }
  });
});

test("dom resources", async () => {
  for (const host of ["localhost", "a.localhost", "x.LOCAL", "[::1]", "0.0.0.0", "127.9.9.9", "10.1.1.1", "172.15.0.1", "172.31.0.1", "192.168.0.1", "8.8.8.8", "example.com", "::ffff:127.0.0.1", ""]) {
    await same("isUnreachable", { host }, isViewerUnreachableHost(host));
  }
  const urls = ["http://localhost:3535/a b.png", " http://10.0.0.1/x?y=1&z=2 ", "https://example.com/a", "file:///etc", "/relative", "data:image/png;base64,AA", "http://[::1]/", "http://mac.local/é"];
  const events = urls.flatMap((u) => [
    { type: 2, data: { node: { type: 0, childNodes: [
      { type: 2, tagName: "img", attributes: { src: u, srcset: `${u} 1x, https://cdn.example/b 2x,`, style: `a:url(${u}) url('${u}') url("${u}') url(   )` } },
      { type: 2, tagName: "link", attributes: { href: u, rel: "shortcut ICON" } },
      { type: 2, tagName: "link", attributes: { href: u, rel: "preload" } },
      { type: 2, tagName: "a", attributes: { href: u, poster: u, _cssText: `@import url("${u}")`, n: 3 } },
      { type: 2, tagName: "video", attributes: { poster: u } },
      { type: 2, tagName: "style", childNodes: [{ type: 3, textContent: `b{c:url( "${u}" )}` }] },
      { type: 2, attributes: { src: u } },
    ] } } },
    { type: 3, data: { source: 0, adds: [{ node: { type: 2, tagName: "img", attributes: { src: u } } }, {}], attributes: [{ attributes: { href: u, src: u, srcset: u } }, {}] } },
    { type: 3, data: { source: 1, attributes: [{ attributes: { src: u } }] } },
    { type: 4, data: { href: u } },
    { type: 2 },
  ]);
  for (const event of events) {
    const copy = structuredClone(event);
    const out = JSON.stringify(rewriteDomEventResources("ctx 1", copy)).replaceAll(encodeURIComponent(domResourceToken("ctx 1")), "TOKEN");
    const got = await rust("rewrite", { ctx: "ctx 1", event });
    expect(JSON.parse(got)).toEqual(JSON.parse(out));
  }
});

test("html to markdown", async () => {
  const pages = [
    "<title> A &amp; <b>B</b> </title><head><meta></head><h1>One</h1><p>two&nbsp;three</p>",
    "<title></title><h2></h2><H3 class=x>Up</h3><h4>no close<h5>ok</h5>",
    `<a href="/a">A</a> <a href='b c'>B</a> <a href=c>C</a> <a href="#x">hash</a> <a href="JavaScript:1">js</a> <a href="">none</a> <a href="/d"></a> <a data-href="/e" href="/f?a=1&amp;b=2">F</a> <a href="http://[">bad</a> <a href="https://base.example/dir/self">https://base.example/dir/self</a>`,
    "<pre>  x\n\n\n\n    y &lt;z&gt;</pre><pre>   </pre>%%TOPICS-FENCE-9%% %%TOPICS-FENCE-0%%",
    "<ul><li>one</li><li></li><li><img></li></ul>-\r\n\r\ntext\r\n-   \r\n- kept\u2028-\u2028end",
    "<table><tr><td>a</td><th>b</th></tr></table><br/><BR >x<!-- <p>hidden</p> --><script>1<2</script><STYLE>x</style><svg><p></svg><noscript>n</noscript><iframe>i</iframe><template>t</template><header>kept</header>",
    "&constructor; &toString; &foo; &#0; &#65; &#x1F600; &#1114112; &#99999999999999999999; &AMP; &Eacute;",
    "<script>unclosed <p>shown</p>",
    "",
  ];
  const pieces = ["<p>", "</p>", "<li>", "</li>", "<pre>", "</pre>", "<h2>", "</h2>", "<a href='x'>", "</a>", "<script>", "</script>", "<!--", "-->", "-", " ", "\n", "\r", "\t", "\u00a0", "&amp;", "&lt;", "word", "<br>", "<", ">", "<div>", "</div>", "<title>", "</title>"];
  for (const html of [...pages, ...soup(pieces, 600, 25)]) {
    for (const base of ["https://base.example/dir/page", undefined]) {
      const page = htmlToMarkdown(html, base);
      await same("markdown", { html, base }, { title: page.title ?? null, markdown: page.markdown });
    }
  }
});

describe("egress proxy", () => {
  test("pure parts", async () => {
    for (const line of ["CONNECT a.example:443 HTTP/1.1", "CONNECT [::1]:443 HTTP/1.0", "CONNECT a:0 HTTP/1.1", "CONNECT a:65536 HTTP/1.1", "CONNECT a:123456 HTTP/1.1", "GET / HTTP/1.1", "CONNECT a_b:1 HTTP/1.1", "CONNECT a:1 HTTP/2", "connect a:1 HTTP/1.1", "CONNECT [x]:1 HTTP/1.1", "CONNECT :1 HTTP/1.1", "CONNECT a:+1 HTTP/1.1", ""]) {
      await same("parseConnect", { line }, parseConnectTarget(line));
    }
    const addrs = [{ address: "1", family: 4 }, { address: "2", family: 4 }, { address: "a", family: 6 }];
    await same("interleave", { addrs }, interleaveFamilies(addrs));
    for (const env of [{}, { HTTPS_PROXY: "x" }, { all_proxy: "x" }, { HTTPS_PROXY: "", no_proxy: "a" }, { NO_PROXY: "b", no_proxy: "c" }]) {
      await same("egressEnv", { url: "http://p", env }, egressProxyEnv("http://p", env));
    }
  });

  test("a live proxy answers the same", async () => {
    const echo = net.createServer((s) => s.once("data", (d) => s.end(d)));
    await new Promise<void>((done) => echo.listen(0, "127.0.0.1", done));
    const port = (echo.address() as net.AddressInfo).port;
    const bun = await startEgressProxy();
    const talk = (proxy: string, request: (auth: string) => string) => new Promise<string>((done) => {
      const url = new URL(proxy);
      const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.write(request(`Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`)));
      let got = "";
      socket.on("data", (d) => (got += d));
      socket.on("close", () => done(got));
      socket.on("error", () => done(got));
    });
    const rustUrl = await rust("startProxy");
    for (const request of [
      () => "GET / HTTP/1.1\r\n\r\n",
      () => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`,
      () => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nProxy-Authorization: Basic eDp5\r\n\r\n`,
      () => `CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: x\r\nX: y\r\n\r\n`,
      (auth: string) => `CONNECT 127.0.0.1:1 HTTP/1.1\r\nproxy-authorization:  ${auth} \r\n\r\n`,
      (auth: string) => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\nping`,
      () => `CONNECT ${"a".repeat(9000)}`,
    ]) {
      expect(await talk(rustUrl, request)).toBe(await talk(bun.url, request));
    }
    await bun.close();
    echo.close();
  });
});

test("dom host: frames and registry", async () => {
  for (const raw of [null, 1, "x", [], {}, { type: "native_dom_host" }, { type: "native_dom_host", used: true }, { type: "native_dom_host", used: 1 }, { type: "host_local_use", x: 1 }, { type: "host_dom_events", events: [] }, { type: "host_dom_events" }, { type: "host_dom_events_chunk", id: "a", index: 0, total: 2, data: "d" }, { type: "host_dom_events_chunk", id: "a", index: "0", total: 2, data: "d" }, { type: "host_page", url: "u", title: 2, canGoBack: false }, { type: "host_page" }]) {
    await same("parseHostFrame", { raw }, parseHostFrame(raw));
  }
  const ev = (type: number, n = 0) => ({ type, data: { n, source: 0, adds: [], node: { type: 2, tagName: "img", attributes: { alt: "a" } } } });
  const steps: any[] = [
    { op: "isSharing", ctx: "c" }, { op: "bootstrap", ctx: "c" }, { op: "command", ctx: "c" }, { op: "page", ctx: "c" },
    { op: "declare", ctx: "c", owner: 1 }, { op: "isHosting", ctx: "c" }, { op: "isHost", ctx: "c", owner: 2 },
    { op: "ingest", ctx: "c", owner: 1, events: [ev(2)] }, { op: "setWanted", ctx: "c", on: true }, { op: "setWanted", ctx: "c", on: true },
    { op: "bootstrap", ctx: "c" },
    { op: "ingest", ctx: "c", owner: 1, events: [ev(3), null, 5, ev(4), ev(2), ev(3, 1), ev(3, 2)] }, { op: "bootstrap", ctx: "c" },
    { op: "ingest", ctx: "c", owner: 1, events: [ev(3, 3), ev(3, 4)] }, { op: "bootstrap", ctx: "c" }, { op: "bootstrap", ctx: "c" },
    { op: "ingest", ctx: "c", owner: 1, events: [ev(2, 9)] }, { op: "bootstrap", ctx: "c" },
    { op: "notePage", ctx: "c", owner: 1, page: { url: "u" } }, { op: "notePage", ctx: "c", owner: 1, page: { url: "u" } },
    { op: "notePage", ctx: "c", owner: 1, page: { url: "u", title: "t" } }, { op: "notePage", ctx: "c", owner: 2, page: { url: "v" } },
    { op: "setSharing", ctx: "c", on: false }, { op: "setWanted", ctx: "c", on: true }, { op: "bootstrap", ctx: "c" },
    { op: "ingest", ctx: "c", owner: 1, events: [ev(2)] }, { op: "isSharing", ctx: "c" }, { op: "setSharing", ctx: "c", on: true },
    { op: "setWanted", ctx: "c", on: true }, { op: "setWanted", ctx: "c", on: false }, { op: "command", ctx: "c" },
    { op: "withdraw", ctx: "c", owner: 2 }, { op: "withdraw", ctx: "c", owner: 1 }, { op: "page", ctx: "c" },
  ];
  const registry = createDomHostRegistry(3);
  const sent: unknown[] = [];
  const owners = [{}, {}, {}];
  const out = steps.map((s) => {
    const r = registry as any;
    if (s.op === "declare") return r.declare(s.ctx, owners[s.owner], (cmd: unknown) => sent.push(cmd)) ?? null;
    if (s.op === "command") return r.command(s.ctx, { type: "host_dom_snapshot" });
    if (s.op === "setSharing" || s.op === "setWanted") return r[s.op](s.ctx, s.on) ?? null;
    if (s.op === "ingest") return clean(r.ingest(s.ctx, owners[s.owner], structuredClone(s.events)));
    if (s.op === "notePage") return r.notePage(s.ctx, owners[s.owner], s.page);
    if (s.op === "withdraw" || s.op === "isHost") return r[s.op](s.ctx, owners[s.owner]);
    return clean(r[s.op](s.ctx));
  });
  await same("registry", { max: 3, steps }, { out, sent });
});

test("created by", async () => {
  const headers: [string, string][][] = [[], [["X-Topics-Action-Origin", "interface"]], [["x-topics-action-origin", "Interface"]], [["X-Topics-Agent", "  bot "]], [["X-Topics-Agent", "bad name"]], [["X-Topics-Source", " chat "]], [["X-Topics-Agent", " "]]];
  const bodies = [null, {}, { createdBy: "agent:x" }, { createdBy: "human" }, { createdBy: 3 }, { createdBy: "cron: x" }, { source: "  s  " }, { source: null, createdSource: "c" }, { source: 1, createdSource: "c" }, { source: "" }, { source: "é".repeat(200) }];
  for (const h of headers) {
    for (const body of bodies) {
      const req = new Request("http://x", { headers: h });
      await same("createdBy", { headers: h, body }, { by: resolveCreatedBy(req, body), ui: isInterfaceRequest(req), source: resolveCreatedSource(req, body as Record<string, unknown>) });
    }
  }
  const path = join(dir("created"), "t.db");
  for (const value of ["a", " a ", "b", "", 1, null]) await same("knownTopic", { db: path, value }, knownTopicId(new Database(path), value));
  new Database(path).run("CREATE TABLE topics(id TEXT)");
  new Database(path).run("INSERT INTO topics VALUES ('a')");
  for (const value of ["a", " a ", "b", "", 1, null]) await same("knownTopic", { db: path, value }, knownTopicId(new Database(path), value));
});

test("wide rows", async () => {
  const path = join(dir("wide"), "w.db");
  const db = new Database(path);
  db.run("CREATE TABLE t(a, b, c, d, e)");
  db.run("INSERT INTO t VALUES (1, 1.5, 'é', x'00ff', NULL), (-9, 2.0, '', x'', 3)");
  const wide = Array.from({ length: 70 }, (_, i) => `a AS c${i}`).join(", ");
  for (const sql of ["SELECT * FROM t", `SELECT ${wide} FROM t`, "SELECT a AS x, b AS x, c FROM t", "SELECT * FROM t WHERE 0"]) {
    await same("wideRows", { db: path, sql }, allWideRows(db.query(sql), null));
  }
  await expect(rust("wideRows", { db: path, sql: "SELECT z FROM t" })).rejects.toThrow("no such column");
});

test("api provider credentials", async () => {
  const roots = { bun: dir("cred-bun"), rust: dir("cred-rust") };
  const env = { OPENAI_API_KEY: "  env-o ", ANTHROPIC_API_KEY: "  " };
  const both = async () => {
    for (const name of ["openai", "claude"] as const) await same("readKey", { name, root: roots.rust, env }, readApiProviderKey(name, roots.bun, env) ?? null);
  };
  const file = (r: string) => join(r, ".topics-secrets", "providers.json");
  await both();
  for (const [name, key] of [["claude", "c\"1\u2028"], ["openai", "o"], ["claude", "c2"]] as const) {
    saveApiProviderKey(name, key, roots.bun);
    await rust("saveKey", { name, key, root: roots.rust });
    expect(readFileSync(file(roots.rust), "utf8")).toBe(readFileSync(file(roots.bun), "utf8"));
    expect(statSync(file(roots.rust)).mode & 0o777).toBe(statSync(file(roots.bun)).mode & 0o777);
    await both();
  }
  for (const damaged of ["[1]", "null", "{", '{"openai":""}', '{"openai":5,"claude":"c"}', '{"other":1,"openai":"k"}', '"x"']) {
    for (const r of Object.values(roots)) writeFileSync(file(r), damaged);
    await both();
    const failed = await errorOf(() => saveApiProviderKey("openai", "n", roots.bun));
    expect(await errorOf(() => rust("saveKey", { name: "openai", key: "n", root: roots.rust }))).toBe(failed);
  }
});

test("direct endpoint store", async () => {
  const roots = { bun: dir("ep-bun"), rust: dir("ep-rust") };
  const inputs: any[] = [
    { label: "Box One", baseUrl: "http://box:1/v1/" },
    { id: "two", label: "Two", baseUrl: "https://two.example", auth: "bearer", modelFilter: ["m"], timeoutMs: 2000, includeUsage: false, contextWindows: { m: 10 } },
    { label: "", baseUrl: "http://x" },
    "junk",
    { id: "two", label: "Dup", baseUrl: "http://dup" },
  ];
  const valid = (input: unknown) => {
    const r = validateDirectEndpoint(input);
    return r.ok ? clean(r.value) : null;
  };
  const validation = () => [...inputs, ...inputs.map(valid)].map((i) => [i, valid(i)]);
  const store = (root: string) => join(root, ".state", "direct-endpoints.json");
  const secrets = (root: string) => join(root, ".topics-secrets", "direct-endpoint-secrets.json");
  const step = async (op: string, args: { id?: string; token?: string; endpoint?: any } = {}) => {
    const b = roots.bun;
    const run: Record<string, () => unknown> = {
      list: () => endpoints.listDirectEndpoints(b),
      get: () => endpoints.getDirectEndpoint(args.id!, b),
      save: () => endpoints.saveDirectEndpoint(args.endpoint, b),
      delete: () => endpoints.deleteDirectEndpoint(args.id!, b),
      readSecret: () => endpoints.readEndpointSecret(args.id!, b),
      writeSecret: () => endpoints.writeEndpointSecret(args.id!, args.token!, b),
      deleteSecret: () => endpoints.deleteEndpointSecret(args.id!, b),
    };
    await same("endpoints", { op, root: roots.rust, validation: validation(), ...args }, run[op]!());
    for (const file of [store, secrets]) {
      expect(existsSync(file(roots.rust))).toBe(existsSync(file(roots.bun)));
      if (existsSync(file(roots.bun))) expect(readFileSync(file(roots.rust), "utf8")).toBe(readFileSync(file(roots.bun), "utf8"));
    }
  };
  await step("list");
  await step("readSecret", { id: "two" });
  await step("save", { endpoint: valid(inputs[0]) });
  await step("save", { endpoint: valid(inputs[1]) });
  await step("save", { endpoint: { ...valid(inputs[1])!, label: "Renamed" } });
  inputs.push({ ...valid(inputs[1])!, label: "Renamed" });
  await step("writeSecret", { id: "two", token: "t" });
  await step("writeSecret", { id: "box-one", token: "u" });
  await step("get", { id: "two" });
  await step("delete", { id: "two" });
  await step("deleteSecret", { id: "absent" });
  for (const content of ["{", "{}", JSON.stringify(inputs)]) {
    for (const r of Object.values(roots)) writeFileSync(store(r), content);
    await step("list");
  }
  for (const content of ["[]", "{", '{"a":" ","b":2,"c":"k"}']) {
    for (const r of Object.values(roots)) writeFileSync(secrets(r), content);
    await step("readSecret", { id: "c" });
    await step("writeSecret", { id: "d", token: "v" });
  }
});

test("channel places", async () => {
  const path = join(dir("channels"), "c.sqlite");
  const check = async () => {
    await same("places", { path }, [...readChannelPlaces(path)]);
    await same("placesById", { path }, Object.entries(readChannelPlacesById(path)));
  };
  await check();
  const db = new Database(path);
  await check();
  db.run("CREATE TABLE turns(id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
  const turn = db.prepare("INSERT INTO turns(chat, thread, meta) VALUES (?, ?, ?)");
  turn.run("1", null, JSON.stringify({ chat_title: "#general", guild_title: "Home" }));
  turn.run("1", "", JSON.stringify({ chat_title: "#renamed" }));
  turn.run("1", "t1", JSON.stringify({ chat_title: "general" }));
  turn.run("2", null, JSON.stringify({ chat_title: "Family", guild_title: "" }));
  turn.run("3", "t3", JSON.stringify({ chat_title: "orphan", guild_title: "Other" }));
  await check();
  db.run("CREATE TABLE threads(chat TEXT, thread TEXT, title TEXT)");
  db.run("INSERT INTO threads VALUES ('1','9','#Plans'), ('1','10',''), ('2','x','Family'), ('4','y',NULL)");
  await check();
  for (const name of [" #General ", "plans", "family", "nobody", ""]) await same("placeOf", { name, path }, channelPlaceOf(name, path));
  turn.run("5", null, JSON.stringify({ chat_title: 12 }));
  await check();
});

test("project family rows and delegated sight", async () => {
  const path = join(dir("family"), "f.db");
  const db = new Database(path);
  await same("family", { db: path }, loadFamilyRows(db));
  db.run("CREATE TABLE projects(id TEXT, name TEXT, path TEXT, archived INTEGER, parent_id TEXT, merge_mode TEXT)");
  db.run("INSERT INTO projects VALUES ('a', NULL, '/a', 1, NULL, 'separa'), ('b', 'B', '/b', 0, 'a', 'junk'), ('c', '', '/c', NULL, '', NULL)");
  await same("family", { db: path }, loadFamilyRows(db));
  await expect(rust("sightList", { db: path, project: "p" })).rejects.toThrow("no such table");
  db.run("CREATE TABLE tasks(id TEXT, text TEXT, project_id TEXT)");
  db.run("CREATE TABLE task_comments(task_id TEXT, content TEXT, kind TEXT, created_at TEXT)");
  db.run("INSERT INTO tasks VALUES ('t', 'card', 'p')");
  db.run("INSERT INTO task_comments VALUES ('t', 'Ok a vista delegato: one', 'review-note', '1'), ('t', 'Ok a vista delegato: two', 'review-note', '2'), ('t', 'other', 'review-note', '3'), ('t', 'Ok a vista delegato', 'comment', '4')");
  await same("sightList", { db: path, project: "p" }, listDelegatedSightApprovals(db, "p"));
  const traces = [{ verdictId: "v1", reviewer: "agent:r", proofs: ["/m/a.png", "b.mp4", "/dir/"] }, { verdictId: "v1", reviewer: "agent:s", proofs: [] }, { verdictId: null, reviewer: "agent:r", proofs: ["x"] }];
  for (const enabled of [true, false]) {
    const notes: string[] = [];
    const svc = { getBoardSettings: () => ({ delegateSightOk: enabled }), get: () => ({ comments: notes.map((content) => ({ kind: "review-note", content })) }), addComment: (a: { content: string }) => notes.push(a.content) };
    const delegation = sightDelegationFor(svc, "p", "t");
    traces.forEach((d) => delegation.trace(d));
    await same("sightTrace", { enabled, ok: false, traces }, { enabled, now: false, notes });
  }
});

test("url probe", async () => {
  const server = Bun.serve({ port: 0, fetch: (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/go") return Response.redirect("/ok", 302);
    if (path === "/loop") return Response.redirect("/loop", 302);
    if (path === "/bare") return new Response(null, { status: 304 });
    return new Response("x", { status: path === "/ok" ? 200 : path === "/post-only" ? (req.method === "HEAD" ? 405 : 200) : 404 });
  } });
  for (const path of ["/ok", "/go", "/missing", "/post-only", "/bare", "/loop"]) {
    const url = `http://127.0.0.1:${server.port}${path}`;
    await same("probe", { url, now: 1 }, (await probeUrl(url)).status);
  }
  for (const url of ["http://127.0.0.1:1/", "not a url"]) await same("probe", { url, now: 1 }, (await probeUrl(url)).status);
  server.stop(true);
});

describe("free gate", () => {
  test("prompt and answer", async () => {
    for (const [title, description, diff] of [["t", null, "d"], ["t", "", ""], ["t", "x".repeat(5000), "y".repeat(61_000)]] as const) {
      await same("freePrompt", { title, description, diff }, freeGatePrompt(title, description, diff));
    }
    for (const text of ['{"approve": true, "reason": "ok"}', 'x {"approve":false} y', '{"approve":"true"}', '{"a":{"approve":true,"reason":7}}', '{"approve":true,}', 'no', '{"approve"} {"approve": true}', '{ "other": 1 } {"reason":"r","approve":true}']) {
      await same("freeAnswer", { text }, parseFreeGateAnswer(text));
    }
  });

  test("the run", async () => {
    for (const model of ["free-auto", "sonnet"]) {
      for (const checksOk of [true, false]) {
        for (const prior of [0, 1]) {
          const comments = Array.from({ length: prior }, () => ({ content: "**Cancello gratuiti: bocciata.** x" }));
          const writes: unknown[] = [];
          const result = await runFreeGate(
            { task: { id: "t", text: "x", description: null, model }, comments, checksOk, cwd: "/" },
            { verify: async () => null, addComment: (c) => writes.push(["comment", c]), setModel: (m) => writes.push(["model", m]) },
          );
          await same("freeRun", { free: isFreeTaskModel(model), checksOk, outcome: freeGateOutcome({ checksOk, verifier: null, priorRejections: prior }) }, { result, writes });
        }
      }
    }
  });

  test("the paid readers", async () => {
    const cases = [
      { diff: " ", answers: {}, held: [] },
      { diff: "d", answers: {}, held: [] },
      { diff: "d", answers: { "claude-code": {}, topics: { content: "junk" }, codex: { content: '{"approve":true,"reason":"y"}' } }, held: [] },
      { diff: "d", answers: { "claude-code": { content: '{"approve":true}' }, codex: { content: '{"approve":false}' } }, held: ["claude-code"] },
    ];
    for (const c of cases) {
      const asked: unknown[] = [];
      const answers = c.answers as Record<string, { content?: string }>;
      const verify = createBilledFreeGateVerifier({
        getProvider: (name) => answers[name] && { connected: true, complete: async (m) => { asked.push([name, m[0]!.content]); const content = answers[name]!.content; if (content === undefined) throw new Error("boom"); return { content }; } },
        isHeld: (p) => c.held.includes(p as never),
        diff: async () => c.diff,
      });
      const verdict = await verify({ taskId: "t", cwd: "/", title: "T", description: null });
      await same("billed", { ...c, title: "T" }, { verdict, asked });
    }
  });
});

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-C", cwd, "-c", "init.defaultBranch=main", ...args], { env: gitEnv });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}
const commit = (repo: string, file: string, text: string) => {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", file);
};

test("push of main", async () => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
  const make = (name: string) => {
    const base = dir(name);
    git(base, "init", "-q", "--bare", "origin.git");
    git(base, "init", "-q", "work");
    const work = join(base, "work");
    commit(work, "a", "1");
    return { base, work };
  };
  const sides = [make("push-bun"), make("push-rust")] as const;
  const everywhere = (fn: (s: (typeof sides)[number]) => void) => sides.forEach(fn);
  const check = async (queue: "on" | "off" | "unknown" | "throw") => {
    const bun = await pushMainToOrigin(sides[0].work, undefined, "main", async () => {
      if (queue === "throw") throw new Error("no answer");
      return queue;
    });
    const got = await rust("pushMain", { repo: sides[1].work, queue });
    const scrub = (v: unknown, base: string) => JSON.stringify(v).replaceAll(base, "<base>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>");
    expect(scrub(got, sides[1].base)).toBe(scrub(bun, sides[0].base));
  };
  await check("off"); // no origin
  everywhere((s) => git(s.work, "remote", "add", "origin", join(s.base, "origin.git")));
  await check("off"); // origin without the branch: fetch fails
  everywhere((s) => git(s.work, "push", "-q", "origin", "main"));
  await check("off");
  everywhere((s) => commit(s.work, "b", "2"));
  for (const queue of ["on", "unknown", "throw", "off"] as const) await check(queue);
  // origin moves on its own: merged, then pushed
  everywhere((s) => {
    git(s.base, "clone", "-q", "origin.git", "other");
    commit(join(s.base, "other"), "c", "3");
    git(join(s.base, "other"), "push", "-q", "origin", "main");
    commit(s.work, "d", "4");
  });
  await check("off");
  // a conflict is aborted and named
  everywhere((s) => {
    git(join(s.base, "other"), "pull", "-q", "origin", "main");
    commit(join(s.base, "other"), "e", "theirs");
    git(join(s.base, "other"), "push", "-q", "origin", "main");
    commit(s.work, "e", "mine");
  });
  await check("off");
  everywhere((s) => git(s.work, "checkout", "-q", "-b", "side"));
  await check("off");
}, 60_000);

test("work ref gate", async () => {
  const repo = dir("workref");
  git(repo, "init", "-q");
  commit(repo, "a", "1");
  const red = { code: 1, output: "  missing reference  " };
  const check = async (verdict: { code: number | null; output: string }) => {
    const bun = await workRefRefusal(repo, { check: async () => ({ code: verdict.code, output: verdict.output.trim() }) });
    await same("workRef", { dir: repo, ...verdict }, bun);
  };
  await check(red);
  mkdirSync(join(repo, ".github/workflows"), { recursive: true });
  writeFileSync(join(repo, ".github/workflows/ci.yaml"), "spec-flow check-work-ref");
  for (const code of [0, 1, 2, null]) await check({ ...red, code });
  git(repo, "add", ".github");
  git(repo, "commit", "-qm", "ci");
  git(repo, "branch", "delivered");
  for (const branch of ["delivered", "absent"]) {
    await same("workRefBranch", { repo, branch, ...red }, await workRefRefusalForBranch(repo, branch, { check: async () => ({ code: 1, output: "missing reference" }) }));
  }
  const bare = dir("workref-none");
  await same("workRef", { dir: bare, ...red }, await workRefRefusal(bare, { check: async () => red }));
});

describe("mac bridge", () => {
  const home = dir("bridge/home");
  const secret = "0123456789abcdef0123456789abcdef"; // allow-secret: fixed fake bridge secret, both sides must sign with the same bytes
  const cfg = { home, secret, env: { TOPICS_MAC_BRIDGE: "1" }, extraRoots: [join(root, "bridge/repo") + "/"] };
  const bun = bridge.bridgeConfig({ env: cfg.env, home, extraRoots: cfg.extraRoots, secret: Buffer.from(secret) });
  mkdirSync(join(home, "bin/sub"), { recursive: true });
  mkdirSync(join(home, "bin/data"), { recursive: true });
  mkdirSync(join(root, "bridge/repo/server"), { recursive: true });
  writeFileSync(join(home, "bin/tool"), "tool\n");
  writeFileSync(join(home, "bin/big"), "é".repeat(200_000));
  for (let i = 0; i < 4; i++) writeFileSync(join(home, `bin/big${i}`), "x".repeat(400_000));
  writeFileSync(join(home, "bin/bytes"), Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x41]));
  writeFileSync(join(home, "bin/..odd"), "x");
  writeFileSync(join(home, "outside"), "x");
  writeFileSync(join(root, "bridge/repo/server/a.ts"), "a");
  symlinkSync(join(home, "outside"), join(home, "bin/out"));
  symlinkSync(join(home, "bin/tool"), join(home, "bin/in"));
  symlinkSync(join(home, "bin/data"), join(home, "bin/alias"));

  test("paths", async () => {
    for (const path of ["/x/.ssh/id", "/x/.ENV", "/x/prod.env.local", "/x/Library/Keychains/a", "/x/My Credentials.txt", "/x/cookies.db", "/x/a.SQLite3-wal", "/x/a.tar.lz4", "/x/data/x", "/x/.claude/settings.local.json", "/x/ſecret", "/x/plain.ts", "/x/.git/config", "/x/id_ed25519.pub"]) {
      await same("denied", { path }, bridge.isDenied(path));
    }
    const extra = [join(root, "bridge/repo/server")];
    for (const asked of ["", "a\u0000b", "~/bin/../x", "x\\..\\y", "bin/tool", "~/bin/tool", "~//bin/./tool", "~/bin", "~/bin/", "~/bin/sub", "~/outside", "~/bin/out", "~/bin/in", "~/bin/alias", "~/bin/nope", "~/bin/..odd", "~/bin/data", `${root}/bridge/repo/server/a.ts`, `${home}-other/bin/x`, "~", "/", "~/.claude/setup/x"]) {
      await same("bridgePath", { cfg, asked, extra }, bridge.checkBridgePath(bun, asked, extra));
    }
  });

  test("tokens", async () => {
    for (const [card, now, end] of [["card", 1000, undefined], ["a.b", 1000, 5000], ["é", 1_700_000_000_000, undefined], ["c", 1000.5, undefined]] as const) {
      const token = bridge.issueCardToken(bun, card, now, end);
      await same("issueToken", { cfg, card, now, end }, token);
      const [b64, mac] = token.split(".");
      for (const t of [token, `${token}.extra`, `${b64}.${mac}x`, `${b64}x.${mac}`, b64!, `.${mac}`, "", "!!.??", Buffer.from("noDot").toString("base64url") + ".x"]) {
        await same("cardOfToken", { token: t }, bridge.cardOfToken(t));
        for (const [asked, at, live] of [[card, now + 1, true], [card, now + 50_000_000, true], ["other", now, true], [card, now, false]] as const) {
          await same("verifyToken", { cfg, token: t, card: asked, now: at, live }, bridge.verifyCardToken(bun, t, asked, at, () => live));
        }
      }
    }
  });

  test("what a card says, and the pack", async () => {
    const texts = [
      "read ~/bin/tool, ~/outside; and (/Users/nobody/x.ts). `~/bin/sub` again ~/bin/tool",
      "open XCode", "run launchctl now", "LaunchAgents folder", "prova sullo schermo vero", "keychains", "xcodebuild",
      "see attachments 1a2b3c4d", "1a2b3c4d attachment", "defaced attachments", "allegati della card 0f0f0f0f", "attached to 12345678x", "attachments\n1a2b3c4d",
      "[[mac-bridge screenshot token=a.b-c_1 url=https://x.it/a?b=1]] [[mac-bridge screenshot token= url=x]] [[mac-bridge read token=a url=b]]",
      "plain work",
    ];
    for (const text of texts) {
      await same("cited", { cfg, text }, {
        attachments: bridge.citedCardAttachments(text), paths: bridge.citedMacPaths(text),
        covers: bridge.bridgeCovers(bun, { text }), requests: bridge.parseBridgeRequests(text),
      });
    }
    for (const text of ["~/bin/tool ~/bin/big ~/bin/sub ~/bin/bytes ~/outside ~/bin/nope", "~/bin/big0 ~/bin/big1 ~/bin/big2 ~/bin/big3 ~/bin/big ~/bin/tool", "nothing"]) {
      const audit: bridge.AuditLine[] = [];
      const pack = bridge.buildPack(bun, { id: "c", text }, (a) => audit.push(a));
      await same("pack", { cfg, text }, { pack, audit, notes: audit.map(bridge.auditNote), instructions: bridge.bridgeInstructions("TK") });
    }
  });

  test("the closed action", async () => {
    for (const host of ["localhost", "x.internal", "a.local", "[::1]", "::", "[fe80::1]", "fc00::1", "fdroid.org", "100.64.0.1", "100.128.0.1", "169.254.1.1", "172.20.1.1", "8.8.8.8", "example.com"]) {
      await same("isPrivate", { host }, bridge.isPrivateHost(host));
    }
    // A mapped loopback: Rust refuses it. Bun still takes it for public until its own fix lands, so it is not compared.
    expect(await rust("isPrivate", { host: "[::ffff:7f00:1]" })).toBe(true);
    const card = "card-1234-long";
    const token = bridge.issueCardToken(bun, card, 0);
    const requests = ["https://a.it/x y", "http://a.it", "https://localhost/", "https://127.1/", "nope", "https://broken.it", "HTTPS://A.IT"]
      .map((url) => ({ token, url })).concat([{ token: "bad.token", url: "https://a.it" }], Array.from({ length: 16 }, () => ({ token, url: "https://a.it" })));
    const outDir = dir("bridge/out");
    const owns = [join(outDir, "card-123-5-1.png"), join(outDir, "absent"), "/etc/hosts", outDir];
    const audit: unknown[] = [];
    const actions = bridge.createBridgeActions({
      cfg: bun, outDir, now: () => 5, audit: (a) => audit.push(a),
      shoot: async (url, out) => { if (url.includes("broken")) throw new Error("no page"); writeFileSync(out, "png"); },
    });
    const out = [];
    for (const r of requests) out.push(await actions.handle(card, { action: "screenshot", ...r }));
    await same("actions", { cfg, card, outDir, requests, owns }, { out, audit, owns: owns.map((p) => actions.ownsMedia(p)) });
  });
});
