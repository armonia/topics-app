/**
 * @covers RUSTSRV-05
 * The native agent's tools, Bun against Rust on the same inputs: results,
 * messages the model reads, files left on disk, errors included.
 *
 *   cargo build --release --manifest-path native/server-native-agent/Cargo.toml
 *   bun test ./native/server-native-agent/parity-tools.test.ts   # with the Bun of `.bun-version`: `Bun.Glob` differs in later ones
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Before the server modules load: they read HOME and the data folder.
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-tools-")));
// The home `os.homedir()` answers cannot be moved from inside Bun: both sides use it.
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.TOPICS_HEAVY_MAX_WAIT_MS = "0";
process.env.PW_OFFLOAD = "off";
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost";
delete process.env.TOPICS_TOOL_SEARCH;

const { homedir } = await import("node:os");
process.env.HOME = homedir();
const { startToolsDriver } = await import("./driver-tools");
const P = "../../server/providers/native";
const tools = await import(`${P}/tools`);
const blank = await import(`${P}/blank-text`);
const timeouts = await import(`${P}/bash-timeout`);
const globs = await import(`${P}/glob-files`);
const images = await import(`${P}/image-normalize`);
const deferral = await import(`${P}/tool-deferral`);
const topics = await import(`${P}/topics-tools`);
const effects = await import(`${P}/turn-effects`);
const mcpServer = await import("../../server/mcp/topics-mcp-server");
const shapes = await import("../../server/services/image-shape");
const { htmlToMarkdown } = await import("../../server/lib/html-to-markdown");
const skills = await import("../../server/lib/slash-command-source");
const holds = await import("../../server/lib/provider-hold");
const registry = await import("../../server/lib/native-command-registry");

let rust: ReturnType<typeof startToolsDriver>;
beforeAll(() => { rust = startToolsDriver(process.env); });
afterAll(() => {
  rust?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** What crosses JSON: no `undefined` keys. */
const plain = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));

// --------------------------------------------------------------------- specs

test("the tool specs are byte for byte those of the TypeScript", async () => {
  expect(JSON.stringify(await rust.ask({ op: "coding_tools" }))).toBe(JSON.stringify(tools.CODING_TOOLS));
  expect(JSON.stringify(await rust.ask({ op: "free_tools" }))).toBe(JSON.stringify(tools.WORKSPACE_FREE_TOOLS));
});

// ----------------------------------------------------------------- the tools

/** Two equal trees, so a write on one side does not feed the other. */
function twin(name: string, fill: (ws: string, out: string) => void): [string, string] {
  return ["ts", "rs"].map((side) => {
    const ws = join(root, name, side, "ws");
    const out = join(root, name, side, "outside");
    mkdirSync(ws, { recursive: true });
    mkdirSync(out, { recursive: true });
    fill(ws, out);
    return ws;
  }) as [string, string];
}

/** The side's own folder is the only difference allowed. */
const side = (s: string, ws: string) => s.replaceAll(join(ws, ".."), "<side>");

async function both(dirs: [string, string], name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const [tsWs, rsWs] = dirs;
  // `<side>` in an input is the folder that holds this side's workspace.
  const at = (ws: string) => JSON.parse(JSON.stringify(input).replaceAll("<side>", join(ws, "..")));
  const ts = plain(await tools.executeTool(name, at(tsWs), { workspace: tsWs, ...(extra.sessionKey ? { sessionKey: extra.sessionKey as string } : {}) }));
  const rs = (await rust.ask({ op: "exec", name, input: at(rsWs), workspace: rsWs, ...extra })).result;
  for (const [r, ws] of [[ts, tsWs], [rs, rsWs]] as const) {
    r.content = side(r.content, ws);
    for (const image of r.images ?? []) image.label = side(image.label, ws);
  }
  return { ts, rs };
}

async function same(dirs: [string, string], name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const { ts, rs } = await both(dirs, name, input, extra);
  expect(rs, `${name} ${JSON.stringify(input)}`).toEqual(ts);
  return ts;
}

function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}

function jpegHeader(width: number, height: number, padding = 0): Buffer {
  const parts = [Buffer.from([0xff, 0xd8])];
  for (let left = padding; left > 0; left -= 60_000) {
    const app = Buffer.alloc(Math.min(left, 60_000) + 4);
    app.writeUInt16BE(0xffe1, 0); app.writeUInt16BE(app.length - 2, 2);
    parts.push(app);
  }
  const sof = Buffer.alloc(11);
  sof.writeUInt16BE(0xffc0, 0); sof.writeUInt16BE(9, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  parts.push(sof);
  return Buffer.concat(parts);
}

describe("read_file, write_file, edit_file, todo_write", () => {
  const dirs = () => twin("files", (ws, out) => {
    writeFileSync(join(ws, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(ws, "empty.txt"), "");
    writeFileSync(join(ws, "crlf.txt"), "\uFEFFa\r\nb");
    writeFileSync(join(ws, "bin.dat"), Buffer.from([0x61, 0xff, 0xfe, 0x0a, 0xc3]));
    writeFileSync(join(ws, "big.txt"), "x".repeat(130_000) + "\ny\n");
    writeFileSync(join(ws, "e.txt"), "a b a");
    writeFileSync(join(ws, "..dots"), "hidden");
    mkdirSync(join(ws, "dir"));
    writeFileSync(join(ws, "a.png"), pngHeader(10, 20));
    writeFileSync(join(ws, "v47.png"), jpegHeader(100, 80));
    writeFileSync(join(ws, "pic.svg"), `<svg width="10" height="10"></svg>`);
    writeFileSync(join(out, "secret.txt"), "no");
    writeFileSync(join(out, "tag.txt"), "<svg viewBox='0 0 1 1'>");
    writeFileSync(join(out, "photo.png"), pngHeader(3, 4));
    writeFileSync(join(out, "late.jpg"), jpegHeader(7, 9, 90_000));
  });
  let d: [string, string];
  beforeAll(() => { d = dirs(); });

  const reads: Record<string, unknown>[] = [
    { path: "a.txt" }, { path: "  a.txt  " }, { path: "a.txt", offset: 2 }, { path: "a.txt", offset: 2, limit: 1 },
    { path: "a.txt", offset: "3" }, { path: "a.txt", offset: "x" }, { path: "a.txt", offset: -4 }, { path: "a.txt", offset: 99 },
    { path: "a.txt", offset: 2.5, limit: 2 }, { path: "a.txt", limit: -1 }, { path: "a.txt", limit: "0" }, { path: "a.txt", limit: 0 },
    { path: "a.txt", limit: "abc" }, { path: "a.txt", limit: true }, { path: "a.txt", limit: [2] },
    { path: "empty.txt" }, { path: "empty.txt", offset: 5 }, { path: "crlf.txt" }, { path: "bin.dat" }, { path: "big.txt" }, { path: "big.txt", offset: 2 },
    { path: "dir" }, { path: "." }, { path: "" }, { path: "nope.txt" }, {}, { path: null }, { path: 5 }, { path: ["a.txt"] },
    { path: "../outside/secret.txt" }, { path: "<side>/outside/secret.txt" }, { path: "<side>/outside/tag.txt" },
    { path: "<side>/outside/photo.png" }, { path: "../outside/late.jpg" }, { path: "../outside/missing.PNG" }, { path: "../outside/missing.txt" },
    { path: "~/topics-none.png" }, { path: "~/topics-none.txt" }, { path: "..dots" }, { path: "dir/../a.txt" },
    { path: "a.png" }, { path: "v47.png" }, { path: "pic.svg" }, { path: "a.txt/x" },
  ];
  test("read_file", async () => {
    for (const input of reads) await same(d, "read_file", input);
  });

  const writes: Record<string, unknown>[] = [
    { path: "new/deep/f.txt", content: "è😀" }, { path: "n.txt" }, { path: "n2.txt", content: null }, { path: "n3.txt", content: 12.5 },
    { path: "n4.txt", content: { a: 1 } }, { content: "no path" }, { path: "dir", content: "x" }, { path: "a.txt/child", content: "x" },
    { path: "a.txt/b/c", content: "x" }, { path: "~/nope.txt", content: "x" }, { path: "/etc/topics-nope", content: "x" },
    { path: "x".repeat(300), content: "x" },
  ];
  test("write_file, and what lands on disk", async () => {
    for (const input of writes) await same(d, "write_file", input);
    for (const f of ["new/deep/f.txt", "n.txt", "n2.txt", "n3.txt", "n4.txt", "undefined"]) {
      expect(readFileSync(join(d[1], f), "utf8"), f).toBe(readFileSync(join(d[0], f), "utf8"));
    }
  });

  test("write_file outside: the scratch folder and a declared root, and nothing with no guard", async () => {
    const scratch = join(tmpdir(), `topics-scratch-${process.pid}.txt`);
    await same(d, "write_file", { path: scratch, content: "x" });
    const closed = await rust.ask({ op: "exec", closed: true, name: "write_file", input: { path: scratch, content: "y" }, workspace: d[1] });
    expect(closed.result).toEqual({ content: `percorso fuori dalla workspace: ${scratch}`, isError: true });
    expect(readFileSync(scratch, "utf8")).toBe("x");
    rmSync(scratch);
  });

  const edits: Record<string, unknown>[] = [
    { path: "e.txt", old: "a", new: "X" }, { path: "e.txt", old: "zz", new: "X" }, { path: "e.txt", old: "", new: "c" }, { path: "e.txt" },
    { path: "nope.txt", old: "b", new: "c" }, { path: "dir", old: "b", new: "c" }, { path: "../outside/secret.txt", old: "n", new: "y" },
  ];
  test("edit_file, the replacement patterns of `String.replace` included", async () => {
    for (const input of edits) await same(d, "edit_file", input);
    for (const replacement of ["$&", "$$", "$`", "$'", "$1", "$<n>", "a$", "$$&", "\\1", null, 7]) {
      for (const ws of d) writeFileSync(join(ws, "r.txt"), "pre MARK post");
      await same(d, "edit_file", { path: "r.txt", old: "MARK", new: replacement });
      expect(readFileSync(join(d[1], "r.txt"), "utf8"), String(replacement)).toBe(readFileSync(join(d[0], "r.txt"), "utf8"));
    }
  });

  test("todo_write and an unknown tool", async () => {
    for (const todos of [
      undefined, null, [], {}, "x", [null], ["s"], [{ content: "\uFEFF ", status: "pending" }], [{ content: "x", status: "done" }], [{ content: 3 }],
      [{ content: " a ", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "in_progress" }, { content: "d", status: "pending" }],
    ]) await same(d, "todo_write", todos === undefined ? {} : { todos });
    await same(d, "nope", {});
    await same(d, "tool_search", { query: "x" });
  });
});

describe("bash", () => {
  let d: [string, string];
  beforeAll(() => { d = twin("bash", (ws) => { mkdirSync(join(ws, "sub")); writeFileSync(join(ws, "f"), ""); }); });

  test("output, exit codes, cwd, environment", async () => {
    for (const input of [
      { command: "echo hi" }, { command: "true" }, { command: "printf '\\n  x  \\n\\n'" }, // The order between the two pipes is only that of arrival: space the writes.
      { command: "echo out; sleep 0.2; echo err >&2; exit 3" },
      { command: "kill -9 $$" }, { command: "pwd", cwd: "sub" }, { command: "pwd", cwd: "gone" }, { command: "pwd", cwd: "f" },
      { command: "pwd", cwd: "../outside" }, { command: "pwd", cwd: "" }, {},
      { command: "echo \"[$TOPICS_SESSION_KEY][$SECRET_TOKEN][$HOME]\"; nice" },
    ]) await same(d, "bash", input, { sessionKey: "topic:parity" });
  }, 60_000);

  test("a huge output keeps the start and the end", async () => {
    for (const command of [
      // ASCII only: a character split across two reads is decoded as two, and where reads split is not fixed. Surrogates below.
      "seq 1 20000", "printf 'a%.0s' $(seq 1 3999); sleep 0.2; printf 'b%.0s' $(seq 1 30000); echo END",
    ]) await same(d, "bash", { command });
    for (const [head, tail, chunks] of [
      [4, 6, ["abc😀", "d", "efghijklmnop"]], [1, 2, ["😀😀", "a", "bbbbbbb"]], [3, 3, ["ab", "cd", "ef", "ghijklmn😀"]], [0, 0, ["abc"]],
    ] as const) {
      const ht = tools.createHeadTail(head, tail);
      for (const c of chunks) ht.append(c);
      expect(await rust.ask({ op: "headtail", head, tail, chunks })).toBe(ht.text());
    }
  }, 60_000);

  test("the deadline: same message, the whole tree dies", async () => {
    const marks = d.map((ws) => join(ws, "late"));
    const command = "(sleep 1; echo late > <side>/ws/late) & echo started; sleep 30";
    const r = await same(d, "bash", { command, timeout: 300 });
    expect(r.content).toContain("[comando ucciso dopo 300ms]");
    await Bun.sleep(1500);
    expect(marks.map((m) => existsSync(m))).toEqual([false, false]);
  }, 30_000);

  test("a background child does not hold the answer", async () => {
    const started = Date.now();
    await same(d, "bash", { command: "nohup sleep 3 > /dev/null & echo ok" });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("an abort, before and during", async () => {
    const before = new AbortController();
    before.abort();
    const ts1 = plain(await tools.executeTool("bash", { command: "echo no" }, { workspace: d[0], signal: before.signal }));
    expect((await rust.ask({ op: "exec", name: "bash", input: { command: "echo no" }, workspace: d[1], aborted: true })).result).toEqual(ts1);
    const during = new AbortController();
    setTimeout(() => during.abort(), 400);
    const ts2 = plain(await tools.executeTool("bash", { command: "echo a; sleep 20" }, { workspace: d[0], signal: during.signal }));
    expect((await rust.ask({ op: "exec", name: "bash", input: { command: "echo a; sleep 20" }, workspace: d[1], abortAfterMs: 400 })).result).toEqual(ts2);
  }, 30_000);

  test("the live tail ends on the same lines", async () => {
    const tails: string[] = [];
    const command = "for i in $(seq 1 3000); do echo line-$i-è; done; sleep 0.6; echo last; sleep 0.6";
    await tools.executeTool("bash", { command }, { workspace: d[0], onOutput: (t: string) => tails.push(t) });
    const rs = (await rust.ask({ op: "exec", name: "bash", input: { command }, workspace: d[1] })).tails as string[];
    expect(rs.at(-1)).toBe(tails.at(-1)!);
  }, 30_000);

  test("no guard, no command", async () => {
    const r = await rust.ask({ op: "exec", closed: true, name: "bash", input: { command: "echo ran > ran" }, workspace: d[1] });
    expect(r.result.isError).toBe(true);
    expect(existsSync(join(d[1], "ran"))).toBe(false);
  });

  test("the timeout of a call", async () => {
    for (const requested of [undefined, null, "500", -1, 0, 0.4, 1.5, 600, 600_001, 9e15]) {
      expect(await rust.ask({ op: "timeout", ...(requested === undefined ? {} : { requested }), fallback: 120_000 }))
        .toBe(timeouts.resolveBashTimeoutMs(requested, 120_000));
    }
  });
});

// ------------------------------------------------------------- grep and glob

const TREE = [
  ".hidden.ts", "a.ts", "B.md", "src/b.ts", "src/deep/c.ts", "src/deep/.d.js", "lib/e.ts", "build/gen.ts", "node_modules/x/i.js",
  ".git/config", "a b/c d.txt", "[x]/y.ts", "{z}.ts", "a,b.ts", "é/è.txt", "😀.txt", "Pics.photoslibrary/p.jpg", "x/y/z/w/v.md",
];
const PATTERNS = [
  "**", "**/*", "*", "*.ts", "**/*.ts", "*/*.ts", "src/**", "src/**/*.ts", "src/*.ts", "src/deep/*.ts", "{src,lib}/**/*.ts", "{build,lib}/*.ts",
  "{src/deep,lib}/*.ts", "**/{c,e}.ts", "?.ts", "[ab].ts", "[!a].ts", "[^a].ts", "[a-z].ts", "[A-Z]*", "[]]*", "[x]/*", "\\[x\\]/*", "\\{z\\}.ts", "*,*",
  "src/", "**/", "*/", "./a.ts", "src//b.ts", "a b/*", "é/*", "?.txt", "nothing/**", "nothing/*.ts", "a.ts/**", "node_modules/**", ".git/*",
  "**/.*", ".*", "a**", "**a.ts", "src/**.ts", "x/**/v.md", "x/*/*/w/*", "{a,{b,c}}*", "{a", "[a", "a}", "", "  ", ".", "./", "/etc/*", "~/x", "../*", "a/../b",
  "**/**/*.md", "*.{ts,md}",
];

describe("glob and grep", () => {
  let d: [string, string];
  beforeAll(() => {
    d = twin("search", (ws, out) => {
      for (const f of TREE) {
        mkdirSync(join(ws, f, ".."), { recursive: true });
        writeFileSync(join(ws, f), `needle in ${f}\n-dash\n`);
      }
      writeFileSync(join(out, "o.ts"), "needle\n");
      symlinkSync(out, join(ws, "out"));
      symlinkSync(join(ws, "a.ts"), join(ws, "link.ts"));
    });
  });

  test("the pattern syntax answers like Bun.Glob", async () => {
    const paths = [...TREE, "Pics.photoslibrary/p", "{a*", "{ab", "[ab", "[a*", "src", "src/deep", "a", "ab.ts", "a/b.ts", "}", "[a", "a}", "{a", "-", "a-b"];
    const patterns = [...PATTERNS, "[a-]*", "a[/]b", "{}", "{,a}.ts", "a\\*", "*(x)", "+(a)", "@(a|b)", "!a", "!!a", "!a*", "!(a)", "!src/**", "[[]*", "a{b,c}d", "**/*.[tj]s", "?", "??.ts"];
    for (const pattern of ["Pics.photoslibrary/*", ...patterns]) {
      const glob = new Bun.Glob(pattern);
      expect(await rust.ask({ op: "globmatch", pattern, paths }), pattern).toEqual(paths.map((p) => glob.match(p)));
    }
  });

  test("the walk", async () => {
    for (const pattern of PATTERNS) await same(d, "glob", { pattern });
    for (const input of [{ pattern: "*", path: "src" }, { pattern: "*", path: "a.ts" }, { pattern: "*", path: "gone" }, { pattern: "*", path: "out" },
      { pattern: "out/*" }, { pattern: "*", path: "../outside" }, { pattern: 5 }, {}]) await same(d, "glob", input);
  });

  test("the bounds", async () => {
    for (const bounds of [{ maxEntries: 3 }, { maxResults: 2 }]) {
      const ts = await globs.globFiles(d[0], "**", bounds);
      const rs = await rust.ask({ op: "glob", root: d[1], pattern: "**", ...bounds });
      expect(rs).toEqual({ ...ts, answer: globs.globAnswer(ts as any) });
    }
  });

  test("grep", async () => {
    // `grep -r` lists in the order of the folder, which the two copies may not share.
    for (const input of [
      { pattern: "needle" }, { pattern: "-dash", path: "src" }, { pattern: "zzz" }, { pattern: "needle", glob: "*.md" },
      { pattern: "[", path: "a.ts" }, { pattern: "needle", path: "a.ts" }, { pattern: "needle", path: "out" }, { pattern: "needle", path: "../x" }, { path: "src" },
    ]) {
      const { ts, rs } = await both(d, "grep", input);
      const sorted = (r: any) => ({ ...r, content: r.content.split("\n").sort() });
      expect(sorted(rs), JSON.stringify(input)).toEqual(sorted(ts));
    }
    const closed = await rust.ask({ op: "exec", closed: true, name: "grep", input: { pattern: "needle" }, workspace: d[1] });
    expect(closed.result.isError).toBe(true);
  });
});

// ----------------------------------------------------------------- web_fetch

const PAGES = [
  `<html><head><title>T &amp; co</title><style>x{}</style></head><body><script>var a="<h1>no</h1>";</script><!-- gone -->
<h2 class="x">Intro</h2><p>Hello&nbsp;<a href="/docs">the docs</a> and <a href="#top">top</a> <a href='javascript:x()'>js</a> <a href=https://e.com/p>https://e.com/p</a></p>
<ul><li>one</li><li><img src=x></li><li>two</li></ul><pre><code>fn  main() {\n\n\n\n    &lt;x&gt;\n}</code></pre><table><tr><td>a</td><th>b</th></tr></table>`,
  `<title>   </title><p>x<br/>y<BR >z</p><H1>Up</H1><h3></h3><svg><text>no</text></svg><iframe src=x></iframe>`,
  `<script>unclosed <p>still here</p>`,
  `<h1>one <h2>two</h2></h1> <pre></pre> <pre>%%TOPICS-FENCE-7%%</pre> %%TOPICS-FENCE-9%%`,
  `&#x41;&#66;&eacute;&foo;&#0;&#xD800;&#x110000;&AMP;&mdash;&hellip;&euro;`,
  `<a href="">empty</a><a href="?q=1&amp;r=2">q</a><a href="//h/x"><b>bold</b> label</a><a href="/x"><img></a>`,
  `a\u00a0\u00a0b\u2028c\uFEFF\n-\u00a0\n- \nkeep - dash`,
  `<p   >ſcript</p><ſcript>x</ſcript><style\u00a0type=a>y</style></ſection>&ſ;&K;<blocKquote>z</blocKquote>`,
  "",
];

describe("web_fetch and html to markdown", () => {
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const as = (body: string | Uint8Array, type: string, status = 200) => new Response(body, { status, headers: { "content-type": type } });
        switch (url.pathname) {
          case "/html": return as(PAGES[Number(url.searchParams.get("n") ?? 0)]!, "text/html; charset=utf-8");
          case "/json": return as('{"b":1.50,"10":[1e21,{}],"2":[],"a":"é\\u0001"}', "application/json");
          case "/badjson": return as("{nope", "application/json");
          case "/text": return as("\uFEFF  plain text \n", "text/plain");
          case "/bom-json": return as('\uFEFF{"a":1}', "application/json");
          case "/png": return as(pngHeader(1, 1), "image/png");
          case "/big": return as("x".repeat(500_000), "text/plain");
          case "/emoji": return as("😀".repeat(3000), "text/plain");
          case "/404": return as("<h1>Nope</h1>", "text/html", 404);
          case "/400": return as('  {"error":"bad"}  ', "application/json", 400);
          case "/teapot": return new Response("x", { status: 418 });
          case "/none": return new Response(new Uint8Array([104, 105]), { headers: { "content-type": "" } });
          case "/redirect": return new Response(null, { status: 302, headers: { location: "/text" } });
          case "/echo": return as(`${req.headers.get("user-agent")}|${req.headers.get("accept")}|${req.headers.get("accept-language")}`, "text/plain");
          default: return as("?", "text/plain", 500);
        }
      },
    });
  });
  afterAll(() => server.stop(true));

  test("htmlToMarkdown", async () => {
    // A lone surrogate (`&#xD800;`) has no UTF-8: it goes out as U+FFFD, as it does from Bun.
    const wellFormed = (p: { markdown: string; title?: string }) => ({ ...p, markdown: p.markdown.toWellFormed() });
    for (const html of PAGES) {
      expect(await rust.ask({ op: "markdown", html, base: "https://example.com/a/b" }), html).toEqual(wellFormed(htmlToMarkdown(html, "https://example.com/a/b")));
      expect(await rust.ask({ op: "markdown", html }), html).toEqual(wellFormed(htmlToMarkdown(html)));
    }
  });

  test("the fetch against a local server", async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const d = twin("web", () => {});
    const paths = ["/html", "/html?n=1", "/html?n=2", "/json", "/badjson", "/text", "/text#frag", "/redirect#frag", "/bom-json", "/png", "/404", "/400", "/teapot", "/none", "/redirect", "/echo", "/x"];
    for (const p of paths) await same(d, "web_fetch", { url: base + p });
    // Past four times the cap, how much was read (so how much is said cut) depends on the transport's chunks.
    const uncounted = (r: any) => ({ ...r, content: r.content.replace(/altri [0-9.]+ caratteri\]$/, "altri N caratteri]") });
    for (const [path, max_chars] of [...[10, 1000, "2000", 1500.5, "x", 0, 900_000].map((c) => ["/big", c] as const), ["/emoji", 1001] as const]) {
      const { ts, rs } = await both(d, "web_fetch", { url: base + path, max_chars });
      expect(uncounted(rs), `${path} ${max_chars}`).toEqual(uncounted(ts));
    }
    for (const url of [undefined, null, "", "nope", "file:///etc/hosts", "data:text/plain,x", "ftp://h/x", 5]) {
      await same(d, "web_fetch", url === undefined ? {} : { url });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------- skill

test("skill: the same folders, gate and refusals", async () => {
  const cwd = join(root, "skill-cwd");
  const skill = (dir: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), body);
  };
  skill(join(home, ".claude/skills/deploy"), "Deploy steps\n");
  skill(join(home, ".claude/skills/long"), "y".repeat(400_000));
  skill(join(home, ".claude/skills/shadowed"), "skill body");
  skill(join(root, "elsewhere/linked"), "linked body");
  symlinkSync(join(root, "elsewhere/linked"), join(home, ".claude/skills/linked"));
  mkdirSync(join(home, ".claude/skills/leak"), { recursive: true });
  writeFileSync(join(root, "secret"), "secret");
  symlinkSync(join(root, "secret"), join(home, ".claude/skills/leak/SKILL.md"));
  skill(join(home, "jarvis/skills-marketplace/skills/market"), "from the market");
  mkdirSync(join(cwd, ".claude/commands"), { recursive: true });
  writeFileSync(join(cwd, ".claude/commands/shadowed.md"), "command");
  const names = ["deploy", "long", "shadowed", "linked", "leak", "market", "nope", "../x", "a/b", "", "1x", "a:b", "x".repeat(129)];
  const check = async () => {
    for (const name of names) {
      expect(await rust.ask({ op: "skill", name, home, cwd }), name).toEqual(plain(tools.loadSkill(name, { home, cwd })));
    }
  };
  await check();
  // With the hub present it is the only skill folder.
  skill(join(home, ".agents/skills/hub-only"), "hub");
  names.push("hub-only");
  await check();
  expect(skills.readSlashCommandSource("hub-only", { home, cwd })?.body).toBe("hub");
});

// ---------------------------------------------------- blank text and captions

test("isBlankForApi", async () => {
  const texts = ["", " ", "\n\t", "a", " a ", "\u00a0", "\ufeff", "\u200b", "\u001c\u001d", "\u0085", "\u2028", "\u3000", "\u180e", "\u0000", ".", "\u{e0001}", "\u2800", "\u115f"];
  expect(await rust.ask({ op: "blank", texts })).toEqual(texts.map(blank.isBlankForApi));
});

test("the path read back from a caption", async () => {
  const texts = [
    images.imageCaption("shot (1).png", 3, 4), `${images.imageCaption("a b.png", 10, 10)}\nnote`, "x (1x2, image attached) tail", "(1x2, image attached)",
    "a\nb (1x2, image attached)", "a\rb (1x2, image attached)", "p (1.5x2, image attached)", "",
  ];
  expect(await rust.ask({ op: "caption", texts })).toEqual(texts.map((t) => images.pathFromImageCaption(t) ?? null));
});

// --------------------------------------------------------------------- images

describe("image shape and normalization", () => {
  const webp = (chunk: string, set: (b: Buffer) => void) => {
    const b = Buffer.alloc(40);
    b.write("RIFF", 0); b.write("WEBP", 8); b.write(chunk, 12); set(b);
    return b;
  };
  const gif = Buffer.from("GIF89a\x05\x00\x06\x00", "latin1");
  const samples: Buffer[] = [
    pngHeader(10, 20), pngHeader(0, 5), pngHeader(5000, 10), pngHeader(10, 10).subarray(0, 20), gif, gif.subarray(0, 8),
    jpegHeader(100, 80), jpegHeader(100, 80, 70_000), Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 4, 0, 0, 0, 0, 0, 0]),
    webp("VP8X", (b) => { b[24] = 9; b[27] = 19; }), webp("VP8 ", (b) => { b.set([0x9d, 0x01, 0x2a], 23); b.writeUInt16LE(30, 26); b.writeUInt16LE(40, 28); }),
    webp("VP8L", (b) => { b[20] = 0x2f; b.writeUInt32LE((19 << 14) | 9, 21); }), webp("VP9 ", () => {}),
    ...[`<svg width="10" height="20">`, `<SVG width='10px' height='5.5'>`, `<svg width="50%" height="1" viewBox="0 0 30 40">`,
      `<svg viewBox="-1,-1 3.5 7">`, `<svg>`, `<svgx width="1" height="1">`, `<svg width="1.2.3" height="1">`, `text <svg\u00a0width = " 4 " height="4"/>`, "plain"]
      .map((s) => Buffer.from(s)),
    Buffer.alloc(0),
  ];

  test("imageShape, from bytes and from a file", async () => {
    for (const [i, b] of samples.entries()) {
      expect(await rust.ask({ op: "shape", data: b.toString("base64") }), `sample ${i}`).toEqual(shapes.imageShapeFromBuffer(b));
      const path = join(root, `shape-${i}`);
      writeFileSync(path, b);
      expect(await rust.ask({ op: "shape_file", path }), `file ${i}`).toEqual(shapes.imageShape(path));
    }
  });

  test("normalizeImage, with and without sips", async () => {
    const big = Buffer.concat([pngHeader(10, 10), Buffer.alloc(4 * 1024 * 1024)]);
    for (const [i, b] of [...samples, big, pngHeader(2001, 1), pngHeader(2000, 2000)].entries()) {
      for (const platform of ["linux", ...(existsSync("/usr/bin/sips") ? ["darwin"] : [])] as NodeJS.Platform[]) {
        const ts = plain(await images.normalizeImage(b, "p.png", platform));
        expect(await rust.ask({ op: "normalize", data: b.toString("base64"), label: "p.png", darwin: platform === "darwin" }), `sample ${i}`).toEqual(ts);
      }
    }
    // Where `sips` is missing, asking for it says so the same way.
    if (!existsSync("/usr/bin/sips")) {
      const b = pngHeader(10, 10);
      expect(await rust.ask({ op: "normalize", data: b.toString("base64"), label: "p", darwin: true })).toEqual(plain(await images.normalizeImage(b, "p", "darwin")));
    }
  }, 30_000);
});

// ------------------------------------------------------------ tool deferral

const spec = (name: string, description = `does ${name}`) => ({ name, description, input_schema: { type: "object", properties: {} } });
const catalog = [
  spec("mcp__demo__weather", "The weather of a city"), spec("mcp__demo__stocks", "Stock prices"), spec("mcp__exa__web_search_exa", "Search the web"),
  spec("mcp__other__weather", "Weather, elsewhere"), spec("browser_click", "Click in the browser"), spec("mcp__z__Ünicode", "ÄÖ İstanbul"),
];

describe("tool deferral", () => {
  const offered = [spec("read_file"), spec("list_tasks"), spec("browser_click"), ...catalog.slice(0, 3)];
  const call = (name: string) => ({ role: "assistant", content: [{ type: "tool_use", id: "t", name, input: {} }] });
  const found = (...names: string[]) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "s", content: names.map((tool_name) => ({ type: "tool_reference", tool_name })) }] });
  const histories = [
    [], [{ role: "user", content: "hi" }], [call("mcp__demo__weather")], [call("mcp__demo__weather"), found("mcp__demo__weather")],
    [found("mcp__old__gone", "mcp__old__gone", "browser_click", "read_file"), call("browser_click"), call("list_tasks")],
    [call("mcp__demo__weather"), call("mcp__demo__stocks"), call("mcp__exa__web_search_exa"), call("browser_click")],
    [{ role: "user", content: [{ type: "tool_result", tool_use_id: "s", content: "text" }, call("mcp__demo__weather").content[0]] }],
  ];

  test("withDeferredMcp, same list in the same order", async () => {
    const names = topics.topicsToolNames();
    for (const list of [offered, [spec("read_file")], catalog.slice(0, 1), [spec("read_file"), spec("run_command")]]) {
      for (const history of histories) {
        for (const off of [false, true]) {
          if (off) process.env.TOPICS_TOOL_SEARCH = "off";
          else delete process.env.TOPICS_TOOL_SEARCH;
          const ts = JSON.stringify(deferral.withDeferredMcp(list as any, history as any));
          const rs = JSON.stringify(await rust.ask({ op: "defer", tools: list, history, names, off }));
          expect(rs).toBe(ts);
        }
      }
    }
    delete process.env.TOPICS_TOOL_SEARCH;
  });

  test("runToolSearch", async () => {
    for (const input of [
      {}, { query: "" }, { query: "  weather " }, { query: "select:mcp__demo__weather, mcp__demo__stocks" }, { query: "SELECT:weather" },
      { query: "select:nope" }, { query: "select:weather,weather", max_results: 1 }, { query: "weather +demo" }, { query: "web search +exa", max_results: "1" },
      { query: "+nothing" }, { query: "+" }, { query: "the", max_results: 2.5 }, { query: "the", max_results: -3 }, { query: "weather", max_results: 99 },
      { query: "istanbul äö" }, { query: "İ" }, { query: "city,stock;web" }, { query: 5 }, { query: null },
    ]) {
      expect(await rust.ask({ op: "tool_search", input, catalog, names: [] }), JSON.stringify(input)).toEqual(plain(deferral.runToolSearch(input, catalog as any)));
    }
  });
});

// ------------------------------------------------------------- Topics tools

describe("Topics tools", () => {
  const table = (profile?: string) => mcpServer.toolsForProfile(profile, process.platform, { cwd: null })
    .map((t: any) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));

  test("topicsToolSpecs filters the project-bound tools", async () => {
    for (const profile of [undefined, "dispatch", "global-orchestrator"]) {
      for (const hasProject of [undefined, true, false]) {
        const ts = topics.topicsToolSpecs(profile, { hasProject });
        const rs = await rust.ask({ op: "topics_specs", specs: table(profile), ...(hasProject === undefined ? {} : { hasProject }) });
        expect(JSON.stringify(rs)).toBe(JSON.stringify(ts));
      }
    }
  });

  test("executeTopicsTool: answers, throws, refusals, the inline screenshot", async () => {
    const shot = join(root, "shot.png");
    writeFileSync(shot, pngHeader(1, 1));
    const answers: Record<string, { ok?: string; err?: string }> = {
      browser_screenshot: { ok: JSON.stringify({ path: shot, format: "png" }) },
      parity_text: { ok: "done" },
      parity_throws: { err: "boom" },
      parity_list: { ok: "null" },
    };
    const originals = { ...mcpServer.TOOL_HANDLERS };
    const seen: unknown[] = [];
    for (const [name, a] of Object.entries(answers)) {
      mcpServer.TOOL_HANDLERS[name] = async (args: any, input: unknown) => {
        const { turnSignal, ...rest } = args;
        seen.push(plain({ name, args: rest, signal: !!turnSignal, input }));
        if (a.err) throw new Error(a.err);
        return a.ok!;
      };
    }
    try {
      const context = { baseUrl: "http://127.0.0.1:1/", sessionKey: "topic:t", topicsHome: "/h", callId: "c1" };
      for (const [name, input, profile] of [
        ["browser_screenshot", { inline: true }], ["browser_screenshot", {}], ["browser_screenshot", { inline: "true" }], ["parity_text", { inline: true }],
        ["parity_throws", {}], ["parity_nope", {}], ["parity_text", {}, "global-orchestrator"],
      ] as const) {
        seen.length = 0;
        const ctx = { ...context, ...(profile ? { profile } : {}) };
        const ts = plain(await topics.executeTopicsTool(name, input as any, ctx));
        const rs = await rust.ask({ op: "topics_call", name, input, context: ctx, names: Object.keys(mcpServer.TOOL_HANDLERS), allowed: mcpServer.isToolAllowedForProfile(profile, name), script: answers });
        expect(rs.result, name).toEqual(ts);
        expect(rs.calls, name).toEqual(seen);
      }
    } finally {
      for (const name of Object.keys(answers)) {
        if (originals[name]) mcpServer.TOOL_HANDLERS[name] = originals[name]!;
        else delete mcpServer.TOOL_HANDLERS[name];
      }
    }
  });
});

// ------------------------------------------------------------- turn effects

test("applyTurnEffects: the same state and the same commands", async () => {
  const now = Date.now();
  const hold = (at: number, window = "five_hour", until = now + 60_000) => ({ e: "hold", at, hold: { untilMs: until, window, reason: "spent" } });
  const lift = (at: number, window = "five_hour") => ({ e: "hold", at, hold: null, lifted: { window, untilMs: now + 60_000 } });
  const usage = (at: number, u: number) => ({ e: "plan_usage", at, u: { fiveHour: { utilization: u, resetsAtMs: now + 60_000 }, sevenDay: null } });
  const scripts: unknown[][] = [
    [hold(now)], [hold(now - 20_000), lift(now - 19_000)], [hold(now - 1000), lift(now - 10_000)], [hold(now), lift(now, "api-down")],
    [hold(now, "five_hour", now - 1)], [hold(now + 50_000), lift(now + 40_000)], [hold(now - 5000, "api-down"), { e: "api_ok", at: now - 6000 }],
    [hold(now - 5000, "api-down"), { e: "api_ok", at: now }], [hold(now), lift(now)], [usage(now, 40), usage(now - 1, 99)], [usage(now, 1), usage(now + 1, 2)],
    [{ e: "cmd_start", pid: 11, command: "sleep 1", at: now }, { e: "cmd_start", pid: 11, command: "again", at: now }, { e: "cmd_end", pid: 11 }, { e: "cmd_end", pid: 12 }],
    [{ e: "cmd_start", pid: 21, command: "a", at: now }, { e: "cmd_start", pid: 22, command: "b", at: now }, { e: "text", d: "x" }],
  ];
  for (const [i, events] of scripts.entries()) {
    holds.clearProviderHold();
    holds.clearPlanUsage();
    registry._resetNativeCommands();
    const controls: unknown[] = [];
    const fx = effects.applyTurnEffects("topic:x", (c: unknown) => controls.push(c));
    for (const ev of events) fx.apply(ev as any);
    const registered = registry.listNativeCommands();
    for (const c of registered) { c.onFreeze(); c.onThaw(1500, "memory"); }
    const active = holds.providerHold();
    const seen = holds.planUsage();
    fx.close();
    expect(registry.listNativeCommands()).toEqual([]);
    const rs = await rust.ask({ op: "effects", events });
    expect(rs.hold, `script ${i}`).toEqual(active ? { untilMs: active.untilMs, window: active.window } : null);
    expect(rs.controls, `script ${i}`).toEqual(controls);
    expect(rs.usageAt, `script ${i}`).toBe(seen?.observedAtMs ?? null);
  }
});

// -------------------------------------------------------------- hosted calls

/** `hosted-calls.ts` with a scripted turn host, in a process of its own: module mocks do not stay here. */
function hostedInBun(cases: unknown[]): any[] {
  const run = spawnSync(process.execPath, [join(import.meta.dir, "driver-tools-hosted.ts")], { input: JSON.stringify(cases), env: process.env, encoding: "utf8", timeout: 30_000 });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
}

test("hosted calls: the same spec, the same answer and the same failures", async () => {
  const history = [{ role: "user", content: "name this" }];
  const ask = { history, model: "m", workspace: "/ws" };
  const round = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 5 };
  const ok = { terminal: "done", turnEnd: { end: "end_turn" } };
  const scripts = [
    { ...ok, events: [["onTextDelta", "Ti", "Ti"], ["usage", round], ["usage", round], ["onTextDelta", "tle", "Title"]] },
    { ...ok, events: [["onTextDelta", "streamed", "streamed"], ["onDone", { result: "final" }]] },
    { ...ok, events: [] },
    { terminal: "done", turnEnd: { end: "max_tokens", detail: "cut" }, events: [["onTextDelta", "  ", "  "]] },
    { terminal: "done", turnEnd: { end: "error", detail: "refused" }, events: [] },
    { terminal: "done", turnEnd: { end: "error" }, events: [] },
    { terminal: null, turnEnd: { end: "error", detail: "died" }, events: [] },
    { terminal: "aborted", turnEnd: { end: "cancelled" }, events: [] },
    { hang: true, events: [["onRefused", "429 rate_limit_error"]] },
    { hang: true, events: [["onRetry", { reason: "529 overloaded" }]] },
    { hang: true, events: [["onRefused", "429"], ["onTextDelta", "a", "a"]] },
    { hang: true, events: [] },
  ];
  const cases = [
    ...scripts.map((script) => ({ op: "complete", ask: { ...ask, ...(script.hang ? {} : { purpose: "title", effort: "low" }) }, script, ...(script.hang ? { deadlineMs: 150 } : {}) })),
    ...[{ ...ok, events: [["usage", round]] }, { terminal: "error", turnEnd: { end: "error", detail: "no" }, events: [] }, { terminal: null, turnEnd: { end: "error" }, events: [] }]
      .flatMap((script) => [
        { op: "ping", ask: { model: "m", effort: "high", system: "s", history, workspace: "/ws", tools: [spec("t")] }, script },
        { op: "ping", ask: { model: "m", history }, script },
      ]),
  ];
  const ts = hostedInBun(cases);
  const names = topics.topicsToolNames();
  const clean = (r: any) => {
    for (const s of r.specs) s.sessionKey = s.sessionKey.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "<id>");
    return r;
  };
  for (const [i, c] of cases.entries()) {
    const rs = clean(await rust.ask({ ...c, names }));
    const expected = clean(ts[i]);
    expect(JSON.stringify(rs.specs), `spec ${i}`).toBe(JSON.stringify(expected.specs));
    expect(rs.outcome, `case ${i}`).toEqual(expected.outcome);
    expect(rs.rounds, `rounds ${i}`).toEqual(expected.rounds);
  }
}, 60_000);
