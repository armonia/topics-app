/**
 * @covers RUSTSRV-05
 * The services area of the crate against the answers recorded from the
 * TypeScript it translates (`parity-services.cases.json`), on the same inputs.
 * Build first: cargo build --release --bin driver_services.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateDirectEndpoint } from "../../shared/direct-endpoints";
import { freeGateOutcome, isFreeTaskModel } from "../../shared/free-models";
import { recordedCases } from "../recorded";

const DRIVER = process.env.TOPICS_AGENTS_SERVICES_DRIVER ?? join(import.meta.dir, "target/release/driver_services");
if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-agents-around/Cargo.toml`);

// The Rust merges in the repositories of the test: identity and settings are the test's, not the machine's.
const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"], env: {
  ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null",
} });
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
const said = recordedCases(import.meta.path, { root });
/** What an answer is filed under: the question, with the folders of this run taken out. */
const question = (fn: string, args: unknown) => `${fn} ${Bun.hash(JSON.stringify(args ?? null).replaceAll(root, "{{root}}")).toString(36)}`;
/** `keyed` replaces the arguments in the key where they hold something of this run. */
const same = async (fn: string, args: object, keyed: object = args) =>
  expect([args, await rust(fn, args)]).toEqual([args, said.take(question(fn, keyed))]);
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
      await same("ipv4ToInt", { ip });
      await same("forbidden4", { ip });
    }
    for (const ip of [...six, ...soup(["f", "fe80", ":", "::", "1.2.3.4", "0", "[", "]"], 300, 9)]) {
      await same("ipv6Groups", { ip });
      await same("forbidden6", { ip });
    }
  });

  const names = { "lan.box": [["192.168.1.9", 4]], "meta.box": [["10.0.0.1", 4], ["169.254.169.254", 4]], "six.box": [["fe80::1", 6]], empty: [] as [string, number][], other: [["10.0.0.2", 4]] } as Record<string, (string | number)[][]>;

  test("endpoint urls", async () => {
    for (const url of ["http://lan.box/v1", "https://LAN.box:8443/v1?a=1#b", "http://meta.box", "http://six.box", "http://empty", "http://nowhere", "ftp://lan.box", "nope", "", "http://u@lan.box", "http://:p@lan.box", "http://127.1", "http://0x7f.0.0.1/", "http://169.254.169.254", "http://[::ffff:169.254.169.254]/", "http://[::1]:80", "http://0.0.0.0", "http://2130706433/", "http://bücher.example"]) {
      await same("checkEndpointUrl", { url, names });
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
      await same("fetchChecked", { url: "http://lan.box/start", names, headers, hops });
    }
  });
});

test("dom resources", async () => {
  for (const host of ["localhost", "a.localhost", "x.LOCAL", "[::1]", "0.0.0.0", "127.9.9.9", "10.1.1.1", "172.15.0.1", "172.31.0.1", "192.168.0.1", "8.8.8.8", "example.com", "::ffff:127.0.0.1", ""]) {
    await same("isUnreachable", { host });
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
    const out = said.take<string>(question("rewrite", event));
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
      await same("markdown", { html, base });
    }
  }
});

describe("egress proxy", () => {
  test("pure parts", async () => {
    for (const line of ["CONNECT a.example:443 HTTP/1.1", "CONNECT [::1]:443 HTTP/1.0", "CONNECT a:0 HTTP/1.1", "CONNECT a:65536 HTTP/1.1", "CONNECT a:123456 HTTP/1.1", "GET / HTTP/1.1", "CONNECT a_b:1 HTTP/1.1", "CONNECT a:1 HTTP/2", "connect a:1 HTTP/1.1", "CONNECT [x]:1 HTTP/1.1", "CONNECT :1 HTTP/1.1", "CONNECT a:+1 HTTP/1.1", ""]) {
      await same("parseConnect", { line });
    }
    const addrs = [{ address: "1", family: 4 }, { address: "2", family: 4 }, { address: "a", family: 6 }];
    await same("interleave", { addrs });
    for (const env of [{}, { HTTPS_PROXY: "x" }, { all_proxy: "x" }, { HTTPS_PROXY: "", no_proxy: "a" }, { NO_PROXY: "b", no_proxy: "c" }]) {
      await same("egressEnv", { url: "http://p", env });
    }
  });

  test("a live proxy answers the same", async () => {
    const echo = net.createServer((s) => s.once("data", (d) => s.end(d)));
    await new Promise<void>((done) => echo.listen(0, "127.0.0.1", done));
    const port = (echo.address() as net.AddressInfo).port;
    const talk = (proxy: string, request: (auth: string) => string) => new Promise<string>((done) => {
      const url = new URL(proxy);
      const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.write(request(`Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`)));
      let got = "";
      socket.on("data", (d) => (got += d));
      socket.on("close", () => done(got));
      socket.on("error", () => done(got));
    });
    const rustUrl = await rust("startProxy");
    for (const [i, request] of [
      () => "GET / HTTP/1.1\r\n\r\n",
      () => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`,
      () => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nProxy-Authorization: Basic eDp5\r\n\r\n`,
      () => `CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: x\r\nX: y\r\n\r\n`,
      (auth: string) => `CONNECT 127.0.0.1:1 HTTP/1.1\r\nproxy-authorization:  ${auth} \r\n\r\n`,
      (auth: string) => `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\nping`,
      () => `CONNECT ${"a".repeat(9000)}`,
    ].entries()) {
      expect(await talk(rustUrl, request)).toBe(said.take<string>(`proxy answer ${i}`));
    }
    echo.close();
  });
});

test("dom host: frames and registry", async () => {
  for (const raw of [null, 1, "x", [], {}, { type: "native_dom_host" }, { type: "native_dom_host", used: true }, { type: "native_dom_host", used: 1 }, { type: "host_local_use", x: 1 }, { type: "host_dom_events", events: [] }, { type: "host_dom_events" }, { type: "host_dom_events_chunk", id: "a", index: 0, total: 2, data: "d" }, { type: "host_dom_events_chunk", id: "a", index: "0", total: 2, data: "d" }, { type: "host_page", url: "u", title: 2, canGoBack: false }, { type: "host_page" }]) {
    await same("parseHostFrame", { raw });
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
  await same("registry", { max: 3, steps });
});

test("created by", async () => {
  const headers: [string, string][][] = [[], [["X-Topics-Action-Origin", "interface"]], [["x-topics-action-origin", "Interface"]], [["X-Topics-Agent", "  bot "]], [["X-Topics-Agent", "bad name"]], [["X-Topics-Source", " chat "]], [["X-Topics-Agent", " "]]];
  const bodies = [null, {}, { createdBy: "agent:x" }, { createdBy: "human" }, { createdBy: 3 }, { createdBy: "cron: x" }, { source: "  s  " }, { source: null, createdSource: "c" }, { source: 1, createdSource: "c" }, { source: "" }, { source: "é".repeat(200) }];
  for (const h of headers) {
    for (const body of bodies) {
      await same("createdBy", { headers: h, body });
    }
  }
  const path = join(dir("created"), "t.db");
  for (const value of ["a", " a ", "b", "", 1, null]) await same("knownTopic", { db: path, value });
  new Database(path).run("CREATE TABLE topics(id TEXT)");
  new Database(path).run("INSERT INTO topics VALUES ('a')");
  for (const value of ["a", " a ", "b", "", 1, null]) await same("knownTopic", { db: path, value });
});

test("wide rows", async () => {
  const path = join(dir("wide"), "w.db");
  const db = new Database(path);
  db.run("CREATE TABLE t(a, b, c, d, e)");
  db.run("INSERT INTO t VALUES (1, 1.5, 'é', x'00ff', NULL), (-9, 2.0, '', x'', 3)");
  const wide = Array.from({ length: 70 }, (_, i) => `a AS c${i}`).join(", ");
  for (const sql of ["SELECT * FROM t", `SELECT ${wide} FROM t`, "SELECT a AS x, b AS x, c FROM t", "SELECT * FROM t WHERE 0"]) {
    await same("wideRows", { db: path, sql });
  }
  await expect(rust("wideRows", { db: path, sql: "SELECT z FROM t" })).rejects.toThrow("no such column");
});

test("api provider credentials", async () => {
  const roots = { bun: dir("cred-bun"), rust: dir("cred-rust") };
  const env = { OPENAI_API_KEY: "  env-o ", ANTHROPIC_API_KEY: "  " };
  const both = async () => {
    for (const name of ["openai", "claude"] as const) await same("readKey", { name, root: roots.rust, env });
  };
  const file = (r: string) => join(r, ".topics-secrets", "providers.json");
  await both();
  for (const [name, key] of [["claude", "c\"1\u2028"], ["openai", "o"], ["claude", "c2"]] as const) {
    await rust("saveKey", { name, key, root: roots.rust });
    const [text, mode] = said.take<[string, number]>(`saved key ${name} ${key}`);
    expect(readFileSync(file(roots.rust), "utf8")).toBe(text);
    expect(statSync(file(roots.rust)).mode & 0o777).toBe(mode);
    await both();
  }
  for (const damaged of ["[1]", "null", "{", '{"openai":""}', '{"openai":5,"claude":"c"}', '{"other":1,"openai":"k"}', '"x"']) {
    writeFileSync(file(roots.rust), damaged);
    await both();
    const failed = said.take<string | null>(`saving over ${damaged}`);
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
    await same("endpoints", { op, root: roots.rust, validation: validation(), ...args });
    for (const [which, file] of [store, secrets].entries()) {
      const left = said.take<string | null>(`endpoint file ${which} after ${op}`);
      expect(existsSync(file(roots.rust)) ? readFileSync(file(roots.rust), "utf8") : null).toBe(left);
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
    writeFileSync(store(roots.rust), content);
    await step("list");
  }
  for (const content of ["[]", "{", '{"a":" ","b":2,"c":"k"}']) {
    writeFileSync(secrets(roots.rust), content);
    await step("readSecret", { id: "c" });
    await step("writeSecret", { id: "d", token: "v" });
  }
});

test("channel places", async () => {
  const path = join(dir("channels"), "c.sqlite");
  const check = async () => {
    await same("places", { path });
    await same("placesById", { path });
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
  for (const name of [" #General ", "plans", "family", "nobody", ""]) await same("placeOf", { name, path });
  turn.run("5", null, JSON.stringify({ chat_title: 12 }));
  await check();
});

test("project family rows and delegated sight", async () => {
  const path = join(dir("family"), "f.db");
  const db = new Database(path);
  await same("family", { db: path });
  db.run("CREATE TABLE projects(id TEXT, name TEXT, path TEXT, archived INTEGER, parent_id TEXT, merge_mode TEXT)");
  db.run("INSERT INTO projects VALUES ('a', NULL, '/a', 1, NULL, 'separa'), ('b', 'B', '/b', 0, 'a', 'junk'), ('c', '', '/c', NULL, '', NULL)");
  await same("family", { db: path });
  await expect(rust("sightList", { db: path, project: "p" })).rejects.toThrow("no such table");
  db.run("CREATE TABLE tasks(id TEXT, text TEXT, project_id TEXT)");
  db.run("CREATE TABLE task_comments(task_id TEXT, content TEXT, kind TEXT, created_at TEXT)");
  db.run("INSERT INTO tasks VALUES ('t', 'card', 'p')");
  db.run("INSERT INTO task_comments VALUES ('t', 'Ok a vista delegato: one', 'review-note', '1'), ('t', 'Ok a vista delegato: two', 'review-note', '2'), ('t', 'other', 'review-note', '3'), ('t', 'Ok a vista delegato', 'comment', '4')");
  await same("sightList", { db: path, project: "p" });
  const traces = [{ verdictId: "v1", reviewer: "agent:r", proofs: ["/m/a.png", "b.mp4", "/dir/"] }, { verdictId: "v1", reviewer: "agent:s", proofs: [] }, { verdictId: null, reviewer: "agent:r", proofs: ["x"] }];
  for (const enabled of [true, false]) {
    await same("sightTrace", { enabled, ok: false, traces });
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
    await same("probe", { url, now: 1 }, { path });
  }
  for (const url of ["http://127.0.0.1:1/", "not a url"]) {
    await same("probe", { url, now: 1 });
  }
  server.stop(true);
});

describe("free gate", () => {
  test("prompt and answer", async () => {
    for (const [title, description, diff] of [["t", null, "d"], ["t", "", ""], ["t", "x".repeat(5000), "y".repeat(61_000)]] as const) {
      await same("freePrompt", { title, description, diff });
    }
    for (const text of ['{"approve": true, "reason": "ok"}', 'x {"approve":false} y', '{"approve":"true"}', '{"a":{"approve":true,"reason":7}}', '{"approve":true,}', 'no', '{"approve"} {"approve": true}', '{ "other": 1 } {"reason":"r","approve":true}']) {
      await same("freeAnswer", { text });
    }
  });

  test("the run", async () => {
    for (const model of ["free-auto", "sonnet"]) {
      for (const checksOk of [true, false]) {
        for (const prior of [0, 1]) {
          await same("freeRun", { free: isFreeTaskModel(model), checksOk, outcome: freeGateOutcome({ checksOk, verifier: null, priorRejections: prior }) }, { model, checksOk, prior });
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
      await same("billed", { ...c, title: "T" });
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
  const make = (name: string) => {
    const base = dir(name);
    git(base, "init", "-q", "--bare", "origin.git");
    git(base, "init", "-q", "work");
    const work = join(base, "work");
    commit(work, "a", "1");
    return { base, work };
  };
  const side = make("push-rust");
  const everywhere = (fn: (s: ReturnType<typeof make>) => void) => fn(side);
  const scrub = (v: unknown, base: string) => JSON.stringify(v).replaceAll(base, "<base>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>");
  let round = 0;
  const check = async (queue: "on" | "off" | "unknown" | "throw") => {
    const bun = said.take<string>(`push ${round++}, queue ${queue}`);
    const got = await rust("pushMain", { repo: side.work, queue });
    expect(scrub(got, side.base)).toBe(bun);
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
    await same("workRef", { dir: repo, ...verdict });
  };
  await check(red);
  mkdirSync(join(repo, ".github/workflows"), { recursive: true });
  writeFileSync(join(repo, ".github/workflows/ci.yaml"), "spec-flow check-work-ref");
  for (const code of [0, 1, 2, null]) await check({ ...red, code });
  git(repo, "add", ".github");
  git(repo, "commit", "-qm", "ci");
  git(repo, "branch", "delivered");
  for (const branch of ["delivered", "absent"]) {
    await same("workRefBranch", { repo, branch, ...red });
  }
  const bare = dir("workref-none");
  await same("workRef", { dir: bare, ...red });
});

describe("mac bridge", () => {
  const home = dir("bridge/home");
  const secret = "0123456789abcdef0123456789abcdef"; // allow-secret: made-up hex fixture of the parity run
  const cfg = { home, secret, env: { TOPICS_MAC_BRIDGE: "1" }, extraRoots: [join(root, "bridge/repo") + "/"] };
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
      await same("denied", { path });
    }
    const extra = [join(root, "bridge/repo/server")];
    for (const asked of ["", "a\u0000b", "~/bin/../x", "x\\..\\y", "bin/tool", "~/bin/tool", "~//bin/./tool", "~/bin", "~/bin/", "~/bin/sub", "~/outside", "~/bin/out", "~/bin/in", "~/bin/alias", "~/bin/nope", "~/bin/..odd", "~/bin/data", `${root}/bridge/repo/server/a.ts`, `${home}-other/bin/x`, "~", "/", "~/.claude/setup/x"]) {
      await same("bridgePath", { cfg, asked, extra });
    }
  });

  test("tokens", async () => {
    for (const [card, now, end] of [["card", 1000, undefined], ["a.b", 1000, 5000], ["é", 1_700_000_000_000, undefined], ["c", 1000.5, undefined]] as const) {
      const token = said.take<string>(question("the token of", { card, now, end }));
      await same("issueToken", { cfg, card, now, end });
      const [b64, mac] = token.split(".");
      for (const t of [token, `${token}.extra`, `${b64}.${mac}x`, `${b64}x.${mac}`, b64!, `.${mac}`, "", "!!.??", Buffer.from("noDot").toString("base64url") + ".x"]) {
        await same("cardOfToken", { token: t });
        for (const [asked, at, live] of [[card, now + 1, true], [card, now + 50_000_000, true], ["other", now, true], [card, now, false]] as const) {
          await same("verifyToken", { cfg, token: t, card: asked, now: at, live });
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
      await same("cited", { cfg, text });
    }
    for (const text of ["~/bin/tool ~/bin/big ~/bin/sub ~/bin/bytes ~/outside ~/bin/nope", "~/bin/big0 ~/bin/big1 ~/bin/big2 ~/bin/big3 ~/bin/big ~/bin/tool", "nothing"]) {
      // The pack carries whole files: compared by the hash of its JSON, keys sorted.
      const digest = (v: unknown) => Bun.hash(JSON.stringify(clean(v), (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x)).replaceAll(root, "{{root}}")).toString(36);
      expect([text, digest(await rust("pack", { cfg, text }))]).toEqual([text, said.take<string>(`pack of ${text}`)]);
    }
  });

  test("the closed action", async () => {
    for (const host of ["localhost", "x.internal", "a.local", "[::1]", "::", "[fe80::1]", "fc00::1", "fdroid.org", "100.64.0.1", "100.128.0.1", "169.254.1.1", "172.20.1.1", "8.8.8.8", "example.com"]) {
      await same("isPrivate", { host });
    }
    // A mapped loopback: Rust refuses it. Bun still takes it for public until its own fix lands, so it is not compared.
    expect(await rust("isPrivate", { host: "[::ffff:7f00:1]" })).toBe(true);
    const card = "card-1234-long";
    const token = said.take<string>("the token of the actions");
    const requests = ["https://a.it/x y", "http://a.it", "https://localhost/", "https://127.1/", "nope", "https://broken.it", "HTTPS://A.IT"]
      .map((url) => ({ token, url })).concat([{ token: "bad.token", url: "https://a.it" }], Array.from({ length: 16 }, () => ({ token, url: "https://a.it" })));
    const outDir = dir("bridge/out");
    const owns = [join(outDir, "card-123-5-1.png"), join(outDir, "absent"), "/etc/hosts", outDir];
    await same("actions", { cfg, card, outDir, requests, owns });
  });
});
