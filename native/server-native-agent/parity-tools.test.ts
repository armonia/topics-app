/**
 * @covers RUSTSRV-05
 * The native agent's tools against what Bun's did on the same inputs: results,
 * messages the model reads, files left on disk, errors included. Bun's answers
 * are recorded in `parity-tools.cases.json`, taken with Bun 1.4.2 from the Bun
 * server before it was removed. Long answers are held as length and SHA-256.
 *
 *   cargo build --release --manifest-path native/server-native-agent/Cargo.toml
 *   bun test ./native/server-native-agent/parity-tools.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { getPriority, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { recordedCases } from "../recorded";
import { startToolsDriver } from "./driver-tools";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-tools-")));
// The home skills are read from. `~` in a tool's input is the account's own (`homedir`).
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.TOPICS_HEAVY_MAX_WAIT_MS = "0";
process.env.PW_OFFLOAD = "off";
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost";
delete process.env.TOPICS_TOOL_SEARCH;

let rust: ReturnType<typeof startToolsDriver>;
beforeAll(() => { rust = startToolsDriver(process.env); });
afterAll(() => {
  rust?.stop();
  rmSync(root, { recursive: true, force: true });
});

// ── Bun's answers, recorded ─────────────────────────────────────────────────

const recorded = recordedCases(import.meta.path);
/** `write_file` outside the workspace: the scratch folder takes it. */
const scratch = join(tmpdir(), `topics-scratch-${process.pid}.txt`);
/** The names a recorded value holds for what is born at run time; longest first. */
const places: Array<[string, string]> = [["{{scratch}}", scratch], ["{{root}}", root], ["{{home}}", homedir()]];
const mask = (t: string) => places.reduce((out, [name, value]) => out.replaceAll(value, name), t);
const unmask = (t: string) => places.reduce((out, [name, value]) => out.replaceAll(name, value), t);
/** What an answer is compared as: itself with sorted keys, or past 1500 characters its length and SHA-256. */
const small = (v: unknown): any => {
  const t = mask(JSON.stringify(v ?? null, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  return t.length < 1500 ? JSON.parse(t) : { sha256: createHash("sha256").update(t).digest("hex"), length: t.length };
};
/** The test running now: the keys of its cases start with it. */
let label = "";
const it = (name: string, run: () => unknown, timeout?: number) => test(name, async () => { label = name; await run(); }, timeout);
/** A recorded answer, in the order the running test asks. */
const record = <T = any>(key: string): T => recorded.take<T>(mask(`${label} | ${key}`));
/** `got` is what Bun answered. */
const asBun = (key: string, got: unknown) => expect(small(got), key).toEqual(record(key));
/** A recorded answer that is handed to Rust as it is. */
const given = <T = any>(key: string): T => JSON.parse(unmask(record(key)));

// --------------------------------------------------------------------- specs

it("the tool specs are byte for byte those of the TypeScript", async () => {
  asBun("coding tools", JSON.stringify(await rust.ask({ op: "coding_tools" })));
  asBun("free tools", JSON.stringify(await rust.ask({ op: "free_tools" })));
});

// ----------------------------------------------------------------- the tools

/** A workspace with a folder beside it. */
function tree(name: string, fill: (ws: string, out: string) => void): string {
  const ws = join(root, name, "ws");
  const out = join(root, name, "outside");
  mkdirSync(ws, { recursive: true });
  mkdirSync(out, { recursive: true });
  fill(ws, out);
  return ws;
}

/** Recorded with the folder that held the workspace named `<side>`. */
const side = (s: string, ws: string) => s.replaceAll(join(ws, ".."), "<side>");

/** Runs a tool and holds Rust's answer to Bun's, seen through `shape`. */
async function same(ws: string, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}, shape: (r: any) => any = (r) => r) {
  // `<side>` in an input is the folder that holds the workspace.
  const at = JSON.parse(JSON.stringify(input).replaceAll("<side>", join(ws, "..")));
  const key = `${name} ${JSON.stringify(input)}`;
  const rs = (await rust.ask({ op: "exec", name, input: at, workspace: ws, ...extra })).result;
  rs.content = side(rs.content, ws);
  for (const image of rs.images ?? []) image.label = side(image.label, ws);
  expect(small(shape(rs)), key).toEqual(record(key));
  return rs;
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
  const dirs = () => tree("files", (ws, out) => {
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
  let d: string;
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
  it("read_file", async () => {
    for (const input of reads) await same(d, "read_file", input);
  });

  const writes: Record<string, unknown>[] = [
    { path: "new/deep/f.txt", content: "è😀" }, { path: "n.txt" }, { path: "n2.txt", content: null }, { path: "n3.txt", content: 12.5 },
    { path: "n4.txt", content: { a: 1 } }, { content: "no path" }, { path: "dir", content: "x" }, { path: "a.txt/child", content: "x" },
    { path: "a.txt/b/c", content: "x" }, { path: "~/nope.txt", content: "x" }, { path: "/etc/topics-nope", content: "x" },
    { path: "x".repeat(300), content: "x" },
  ];
  it("write_file, and what lands on disk", async () => {
    for (const input of writes) await same(d, "write_file", input);
    for (const f of ["new/deep/f.txt", "n.txt", "n2.txt", "n3.txt", "n4.txt", "undefined"]) {
      asBun(`disk ${f}`, readFileSync(join(d, f), "utf8"));
    }
  });

  it("write_file outside: the scratch folder and a declared root, and nothing with no guard", async () => {
    rmSync(scratch, { force: true });
    await same(d, "write_file", { path: scratch, content: "x" });
    const closed = await rust.ask({ op: "exec", closed: true, name: "write_file", input: { path: scratch, content: "y" }, workspace: d });
    expect(closed.result).toEqual({ content: `percorso fuori dalla workspace: ${scratch}`, isError: true });
    expect(readFileSync(scratch, "utf8")).toBe("x");
    rmSync(scratch);
  });

  const edits: Record<string, unknown>[] = [
    { path: "e.txt", old: "a", new: "X" }, { path: "e.txt", old: "zz", new: "X" }, { path: "e.txt", old: "", new: "c" }, { path: "e.txt" },
    { path: "nope.txt", old: "b", new: "c" }, { path: "dir", old: "b", new: "c" }, { path: "../outside/secret.txt", old: "n", new: "y" },
  ];
  it("edit_file, the replacement patterns of `String.replace` included", async () => {
    for (const input of edits) await same(d, "edit_file", input);
    for (const replacement of ["$&", "$$", "$`", "$'", "$1", "$<n>", "a$", "$$&", "\\1", null, 7]) {
      writeFileSync(join(d, "r.txt"), "pre MARK post");
      await same(d, "edit_file", { path: "r.txt", old: "MARK", new: replacement });
      asBun(`r.txt after ${String(replacement)}`, readFileSync(join(d, "r.txt"), "utf8"));
    }
  });

  it("todo_write and an unknown tool", async () => {
    for (const todos of [
      undefined, null, [], {}, "x", [null], ["s"], [{ content: "\uFEFF ", status: "pending" }], [{ content: "x", status: "done" }], [{ content: 3 }],
      [{ content: " a ", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "in_progress" }, { content: "d", status: "pending" }],
    ]) await same(d, "todo_write", todos === undefined ? {} : { todos });
    await same(d, "nope", {});
    await same(d, "tool_search", { query: "x" });
  });
});

describe("bash", () => {
  let d: string;
  beforeAll(() => { d = tree("bash", (ws) => { mkdirSync(join(ws, "sub")); writeFileSync(join(ws, "f"), ""); }); });

  it("output, exit codes, cwd, environment", async () => {
    for (const input of [
      { command: "echo hi" }, { command: "true" }, { command: "printf '\\n  x  \\n\\n'" }, // The order between the two pipes is only that of arrival: space the writes.
      { command: "echo out; sleep 0.2; echo err >&2; exit 3" },
      { command: "kill -9 $$" }, { command: "pwd", cwd: "sub" }, { command: "pwd", cwd: "gone" }, { command: "pwd", cwd: "f" },
      { command: "pwd", cwd: "../outside" }, { command: "pwd", cwd: "" }, {},
    ]) await same(d, "bash", input, { sessionKey: "topic:parity" });
    // `nice` prints this machine's own niceness too: only what the tool adds is Bun's.
    await same(d, "bash", { command: "echo \"[$TOPICS_SESSION_KEY][$SECRET_TOKEN][$HOME]\"; nice" }, { sessionKey: "topic:parity" },
      (r) => ({ ...r, content: r.content.replace(/-?\d+(?=\s*$)/, (n: string) => `own+${Number(n) - getPriority()}`) }));
  }, 60_000);

  it("a huge output keeps the start and the end", async () => {
    for (const command of [
      // ASCII only: a character split across two reads is decoded as two, and where reads split is not fixed. Surrogates below.
      "seq 1 20000", "printf 'a%.0s' $(seq 1 3999); sleep 0.2; printf 'b%.0s' $(seq 1 30000); echo END",
    ]) await same(d, "bash", { command });
    for (const [head, tail, chunks] of [
      [4, 6, ["abc😀", "d", "efghijklmnop"]], [1, 2, ["😀😀", "a", "bbbbbbb"]], [3, 3, ["ab", "cd", "ef", "ghijklmn😀"]], [0, 0, ["abc"]],
    ] as const) {
      asBun(`headtail ${head} ${tail}`, await rust.ask({ op: "headtail", head, tail, chunks }));
    }
  }, 60_000);

  it("the deadline: same message, the whole tree dies", async () => {
    const mark = join(d, "late");
    const command = "(sleep 1; echo late > <side>/ws/late) & echo started; sleep 30";
    const r = await same(d, "bash", { command, timeout: 300 });
    expect(r.content).toContain("[comando ucciso dopo 300ms]");
    await Bun.sleep(1500);
    expect(existsSync(mark)).toBe(false);
  }, 30_000);

  it("a background child does not hold the answer", async () => {
    const started = Date.now();
    await same(d, "bash", { command: "nohup sleep 3 > /dev/null & echo ok" });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("an abort, before and during", async () => {
    asBun("aborted before", (await rust.ask({ op: "exec", name: "bash", input: { command: "echo no" }, workspace: d, aborted: true })).result);
    asBun("aborted during", (await rust.ask({ op: "exec", name: "bash", input: { command: "echo a; sleep 20" }, workspace: d, abortAfterMs: 400 })).result);
  }, 30_000);

  it("the live tail ends on the same lines", async () => {
    const command = "for i in $(seq 1 3000); do echo line-$i-è; done; sleep 0.6; echo last; sleep 0.6";
    const rs = (await rust.ask({ op: "exec", name: "bash", input: { command }, workspace: d })).tails as string[];
    asBun("last tail", rs.at(-1));
  }, 30_000);

  it("no guard, no command", async () => {
    const r = await rust.ask({ op: "exec", closed: true, name: "bash", input: { command: "echo ran > ran" }, workspace: d });
    expect(r.result.isError).toBe(true);
    expect(existsSync(join(d, "ran"))).toBe(false);
  });

  it("the timeout of a call", async () => {
    for (const requested of [undefined, null, "500", -1, 0, 0.4, 1.5, 600, 600_001, 9e15]) {
      asBun(`timeout ${String(requested)}`, await rust.ask({ op: "timeout", ...(requested === undefined ? {} : { requested }), fallback: 120_000 }));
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
  let d: string;
  beforeAll(() => {
    d = tree("search", (ws, out) => {
      for (const f of TREE) {
        mkdirSync(join(ws, f, ".."), { recursive: true });
        writeFileSync(join(ws, f), `needle in ${f}\n-dash\n`);
      }
      writeFileSync(join(out, "o.ts"), "needle\n");
      symlinkSync(out, join(ws, "out"));
      symlinkSync(join(ws, "a.ts"), join(ws, "link.ts"));
    });
  });

  it("the pattern syntax answers like Bun.Glob", async () => {
    const paths = [...TREE, "Pics.photoslibrary/p", "{a*", "{ab", "[ab", "[a*", "src", "src/deep", "a", "ab.ts", "a/b.ts", "}", "[a", "a}", "{a", "-", "a-b"];
    const patterns = [...PATTERNS, "[a-]*", "a[/]b", "{}", "{,a}.ts", "a\\*", "*(x)", "+(a)", "@(a|b)", "!a", "!!a", "!a*", "!(a)", "!src/**", "[[]*", "a{b,c}d", "**/*.[tj]s", "?", "??.ts"];
    for (const pattern of ["Pics.photoslibrary/*", ...patterns]) {
      asBun(`match ${pattern}`, await rust.ask({ op: "globmatch", pattern, paths }));
    }
  });

  it("the walk", async () => {
    for (const pattern of PATTERNS) await same(d, "glob", { pattern });
    for (const input of [{ pattern: "*", path: "src" }, { pattern: "*", path: "a.ts" }, { pattern: "*", path: "gone" }, { pattern: "*", path: "out" },
      { pattern: "out/*" }, { pattern: "*", path: "../outside" }, { pattern: 5 }, {}]) await same(d, "glob", input);
  });

  it("the bounds", async () => {
    for (const bounds of [{ maxEntries: 3 }, { maxResults: 2 }]) {
      asBun(`bounds ${JSON.stringify(bounds)}`, await rust.ask({ op: "glob", root: d, pattern: "**", ...bounds }));
    }
  });

  it("grep", async () => {
    // `grep -r` lists in the order of the folder, which the two copies may not share.
    for (const input of [
      { pattern: "needle" }, { pattern: "-dash", path: "src" }, { pattern: "zzz" }, { pattern: "needle", glob: "*.md" },
      { pattern: "[", path: "a.ts" }, { pattern: "needle", path: "a.ts" }, { pattern: "needle", path: "out" }, { pattern: "needle", path: "../x" }, { path: "src" },
    ]) {
      await same(d, "grep", input, {}, (r) => ({ ...r, content: r.content.split("\n").sort() }));
    }
    const closed = await rust.ask({ op: "exec", closed: true, name: "grep", input: { pattern: "needle" }, workspace: d });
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

  it("htmlToMarkdown", async () => {
    // A lone surrogate (`&#xD800;`) has no UTF-8: it goes out as U+FFFD, as it does from Bun.
    const wellFormed = (p: { markdown: string; title?: string }) => ({ ...p, markdown: p.markdown.toWellFormed() });
    for (const html of PAGES) {
      asBun(`with a base ${html}`, await rust.ask({ op: "markdown", html, base: "https://example.com/a/b" }));
      asBun(`without a base ${html}`, await rust.ask({ op: "markdown", html }));
    }
  });

  it("the fetch against a local server", async () => {
    const base = `http://127.0.0.1:${server.port}`;
    places.unshift(["{{web}}", `127.0.0.1:${server.port}`]);
    const d = tree("web", () => {});
    const paths = ["/html", "/html?n=1", "/html?n=2", "/json", "/badjson", "/text", "/text#frag", "/redirect#frag", "/bom-json", "/png", "/404", "/400", "/teapot", "/none", "/redirect", "/echo", "/x"];
    for (const p of paths) await same(d, "web_fetch", { url: base + p });
    // Past four times the cap, how much was read (so how much is said cut) depends on the transport's chunks.
    const uncounted = (r: any) => ({ ...r, content: r.content.replace(/altri [0-9.]+ caratteri\]$/, "altri N caratteri]") });
    for (const [path, max_chars] of [...[10, 1000, "2000", 1500.5, "x", 0, 900_000].map((c) => ["/big", c] as const), ["/emoji", 1001] as const]) {
      await same(d, "web_fetch", { url: base + path, max_chars }, {}, uncounted);
    }
    for (const url of [undefined, null, "", "nope", "file:///etc/hosts", "data:text/plain,x", "ftp://h/x", 5]) {
      await same(d, "web_fetch", url === undefined ? {} : { url });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------- skill

it("skill: the same folders, gate and refusals", async () => {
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
      asBun(`skill ${name}`, await rust.ask({ op: "skill", name, home, cwd }));
    }
  };
  await check();
  // With the hub present it is the only skill folder.
  skill(join(home, ".agents/skills/hub-only"), "hub");
  names.push("hub-only");
  await check();
  expect((await rust.ask({ op: "skill", name: "hub-only", home, cwd })).content).toContain("hub");
});

// ---------------------------------------------------- blank text and captions

it("isBlankForApi", async () => {
  const texts = ["", " ", "\n\t", "a", " a ", "\u00a0", "\ufeff", "\u200b", "\u001c\u001d", "\u0085", "\u2028", "\u3000", "\u180e", "\u0000", ".", "\u{e0001}", "\u2800", "\u115f"];
  asBun("blank", await rust.ask({ op: "blank", texts }));
});

it("the path read back from a caption", async () => {
  const captions = given<string[]>("captions");
  const texts = [
    captions[0]!, `${captions[1]}\nnote`, "x (1x2, image attached) tail", "(1x2, image attached)",
    "a\nb (1x2, image attached)", "a\rb (1x2, image attached)", "p (1.5x2, image attached)", "",
  ];
  asBun("caption paths", await rust.ask({ op: "caption", texts }));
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

  it("imageShape, from bytes and from a file", async () => {
    for (const [i, b] of samples.entries()) {
      asBun(`shape ${i}`, await rust.ask({ op: "shape", data: b.toString("base64") }));
      const path = join(root, `shape-${i}`);
      writeFileSync(path, b);
      asBun(`shape of file ${i}`, await rust.ask({ op: "shape_file", path }));
    }
  });

  it("normalizeImage, with and without sips", async () => {
    const big = Buffer.concat([pngHeader(10, 10), Buffer.alloc(4 * 1024 * 1024)]);
    for (const [i, b] of [...samples, big, pngHeader(2001, 1), pngHeader(2000, 2000)].entries()) {
      // Only the road without `sips`: what `sips` makes of a picture is the Mac's own, not a case.
      asBun(`normalize ${i}`, await rust.ask({ op: "normalize", data: b.toString("base64"), label: "p.png", darwin: false }));
    }
    // Where `sips` is missing, asking for it says so the same way.
    if (!existsSync("/usr/bin/sips")) {
      const b = pngHeader(10, 10);
      asBun("normalize on a Mac without sips", await rust.ask({ op: "normalize", data: b.toString("base64"), label: "p", darwin: true }));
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

  it("withDeferredMcp, same list in the same order", async () => {
    const names = given<string[]>("tool names");
    let n = 0;
    for (const list of [offered, [spec("read_file")], catalog.slice(0, 1), [spec("read_file"), spec("run_command")]]) {
      for (const history of histories) {
        for (const off of [false, true]) {
          const rs = JSON.stringify(await rust.ask({ op: "defer", tools: list, history, names, off }));
          asBun(`defer ${n++}`, rs);
        }
      }
    }
    delete process.env.TOPICS_TOOL_SEARCH;
  });

  it("runToolSearch", async () => {
    for (const input of [
      {}, { query: "" }, { query: "  weather " }, { query: "select:mcp__demo__weather, mcp__demo__stocks" }, { query: "SELECT:weather" },
      { query: "select:nope" }, { query: "select:weather,weather", max_results: 1 }, { query: "weather +demo" }, { query: "web search +exa", max_results: "1" },
      { query: "+nothing" }, { query: "+" }, { query: "the", max_results: 2.5 }, { query: "the", max_results: -3 }, { query: "weather", max_results: 99 },
      { query: "istanbul äö" }, { query: "İ" }, { query: "city,stock;web" }, { query: 5 }, { query: null },
    ]) {
      asBun(`search ${JSON.stringify(input)}`, await rust.ask({ op: "tool_search", input, catalog, names: [] }));
    }
  });
});

// ------------------------------------------------------------- Topics tools

describe("Topics tools", () => {
  /** Bun's catalog for a profile, in the MCP shape. */
  const table = (profile?: string) => given<unknown[]>(`catalog ${profile}`);

  it("topicsToolSpecs filters the project-bound tools", async () => {
    for (const profile of [undefined, "dispatch", "global-orchestrator"]) {
      for (const hasProject of [undefined, true, false]) {
        const rs = await rust.ask({ op: "topics_specs", catalog: table(profile), ...(hasProject === undefined ? {} : { hasProject }) });
        asBun(`specs ${profile} ${hasProject}`, JSON.stringify(rs));
      }
    }
  });

  it("executeTopicsTool: answers, throws, refusals, the inline screenshot", async () => {
    const shot = join(root, "shot.png");
    writeFileSync(shot, pngHeader(1, 1));
    const answers: Record<string, { ok?: string; err?: string }> = {
      browser_screenshot: { ok: JSON.stringify({ path: shot, format: "png" }) },
      parity_text: { ok: "done" },
      parity_throws: { err: "boom" },
      parity_list: { ok: "null" },
    };
    const context = { baseUrl: "http://127.0.0.1:1/", sessionKey: "topic:t", topicsHome: "/h", callId: "c1" };
    for (const [name, input, profile] of [
      ["browser_screenshot", { inline: true }], ["browser_screenshot", {}], ["browser_screenshot", { inline: "true" }], ["parity_text", { inline: true }],
      ["parity_throws", {}], ["parity_nope", {}], ["parity_text", {}, "global-orchestrator"],
    ] as const) {
      const ctx = { ...context, ...(profile ? { profile } : {}) };
      const key = `call ${name} ${JSON.stringify(input)} ${profile}`;
      const names = given<string[]>(`${key}, names`);
      const allowed = given<boolean>(`${key}, allowed`);
      const rs = await rust.ask({ op: "topics_call", name, input, context: ctx, names, allowed, script: answers });
      asBun(key, { result: rs.result, calls: rs.calls });
    }
  });
});

// ------------------------------------------------------------- turn effects

it("applyTurnEffects: the same state and the same commands", async () => {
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
  // Times are born from this run's clock: they are recorded as distances from it.
  const fromNow = (v: unknown) => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === "number" && Math.abs(x - now) < 1e8 ? `now+${x - now}` : x)));
  for (const [i, events] of scripts.entries()) {
    const rs = await rust.ask({ op: "effects", events });
    asBun(`script ${i}`, fromNow({ hold: rs.hold, controls: rs.controls, usageAt: rs.usageAt }));
  }
});

// -------------------------------------------------------------- hosted calls

it("hosted calls: the same spec, the same answer and the same failures", async () => {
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
  const names = given<string[]>("tool names");
  const clean = (r: any) => {
    for (const spec of r.specs) spec.sessionKey = spec.sessionKey.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "<id>");
    return { specs: JSON.stringify(r.specs), outcome: r.outcome, rounds: r.rounds };
  };
  for (const [i, c] of cases.entries()) {
    const rs = clean(await rust.ask({ ...c, names }));
    asBun(`case ${i}`, rs);
  }
}, 60_000);
