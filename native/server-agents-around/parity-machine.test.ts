/**
 * @covers RUSTSRV-05
 * Parity of the `machine` area: the Rust translation held to what Bun's code
 * answered on the same inputs, error cases included (recorded in
 * `parity-machine.cases.json`).
 *
 *   bun test ./native/server-agents-around/parity-machine.test.ts
 */
import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { recordedCases } from "../recorded";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";


const scratch = realpathSync(mkdtempSync(join(tmpdir(), "parity-machine-")));
const cases = recordedCases(import.meta.path, { scratch, home: homedir(), cwd: process.cwd() });
let current = "";
const test = (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; return fn() as Promise<void>; }, timeout);
/** What Bun answered at this point of the test (`key` names it where the order is not fixed). */
function said<T = any>(key = current): T {
  return cases.take<T>(key);
}
let driver: Bun.Subprocess<"pipe", "pipe", "inherit">;
let replies: ReadableStreamDefaultReader<Uint8Array>;
let pending = "";

async function rust(op: string, args: Record<string, unknown> = {}): Promise<any> {
  driver.stdin.write(JSON.stringify({ op, ...args }) + "\n");
  driver.stdin.flush();
  while (!pending.includes("\n")) {
    const { value, done } = await replies.read();
    if (done) throw new Error("driver closed");
    pending += new TextDecoder().decode(value);
  }
  const at = pending.indexOf("\n");
  const line = pending.slice(0, at);
  pending = pending.slice(at + 1);
  return JSON.parse(line);
}


function dir(name: string): string {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function executable(path: string, body = "#!/bin/sh\n"): string {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

beforeAll(async () => {
  const manifest = join(import.meta.dir, "Cargo.toml");
  const build = Bun.spawnSync(["cargo", "build", "--quiet", "--bin", "driver_machine", "--manifest-path", manifest], { stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("driver build failed");
  const target = process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "target");
  driver = Bun.spawn([join(target, "debug/driver_machine")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  replies = driver.stdout.getReader();
}, 600_000);

afterAll(() => {
  driver?.kill();
  rmSync(scratch, { recursive: true, force: true });
});

describe("paths and binaries", () => {
  test("expandHome", async () => {
    for (const input of ["~", " ~ ", "~/a b", "~\\x", "~other", "", "  ", "/x ", "a/~", "\ufeff~/x\u00a0"]) {
      expect(await rust("expandHome", { input, home: homedir() })).toBe(said());
    }
  });

  test("the stored bin paths, malformed values included", async () => {
    const stored = [null, "", "{", "[]", "3", "null", '{"codex":"  /a ","nope":"/b","muse":"","gemini":7}', '{"muse":"/m","codex":"/c"}'];
    for (const raw of stored) {
      expect(await rust("binPaths", { raw })).toEqual(said());
      for (const [id, path] of [["codex", " /new "], ["muse", null], ["kimi-code", "/k"]] as const) {
        expect(await rust("writeBinPath", { raw, id, path })).toBe(said());
      }
    }
  });

  test("the resolver order: settings, env, PATH, known places", async () => {
    const name = "topics-fake-cli-xyz";
    const [chosen, env, onPath, known] = ["chosen", "env", "path", "known"].map((d) => executable(join(dir(`bin-${d}`), name)));
    const plain = join(dir("bin-plain"), name);
    writeFileSync(plain, "not executable");
    const cases = [
      { raw: JSON.stringify({ muse: chosen }), envBin: env, path: join(scratch, "bin-path") },
      { raw: JSON.stringify({ muse: "/gone" }), envBin: env, path: join(scratch, "bin-path") },
      { raw: null, envBin: "/gone", path: join(scratch, "bin-path") },
      { raw: null, envBin: "", path: join(scratch, "bin-plain") },
      { raw: null, envBin: "", path: "/nowhere" },
    ];
    for (const c of cases) {
      for (const posixPaths of [[known!], ["/gone"]]) {
        const bun = said();
        const out = await rust("resolve", { raw: c.raw, posixPaths, env: { TOPICS_TEST_FAKE_CLI_BIN: c.envBin, PATH: c.path, HOME: scratch } });
        expect(out).toBe(bun);
      }
    }
    expect(onPath).toBeDefined();
  });

  test("detectAgents on a machine with some agents installed", async () => {
    const home = dir("detect-home");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    const path = dir("detect-path");
    executable(join(home, ".local/bin/muse"));
    executable(join(path, "opencode"));
    const env = { HOME: home, PATH: path };
    const bun = await said<any[]>();
    const found = Object.fromEntries(bun.map((a: any) => [a.id, a.path]));
    const out = await rust("detect", { env, raw: null, others: { claude: found["claude-code"], codex: found.codex, kimi: found["kimi-code"] } });
    expect(out).toEqual(bun);
    expect(found.opencode).toBe(join(path, "opencode"));
    expect(found.muse).toBe(join(home, ".local/bin/muse"));
  }, 30_000);
});

describe("environment and folders", () => {
  test("agentBaseEnv", async () => {
    const home = dir("env-home");
    mkdirSync(join(home, ".claude/setup/shared/pw-offload"), { recursive: true });
    writeFileSync(join(home, ".claude/setup/shared/pw-offload/preload.cjs"), "");
    const base = { PATH: "/bin", LANG: "", ANTHROPIC_API_KEY: "k", TOPICS_LICENSE_TOKEN: "t", NODE_OPTIONS: "--x", OS: "o", "ProgramFiles(x86)": "p", AUTH_X: "a" };
    for (const env of [base, { ...base, HOME: home }, { ...base, HOME: home, PW_OFFLOAD: "off" }, { HOME: home + "/" }, { HOME: "" }]) {
      const out = await rust("agentEnv", { env });
      expect(Object.entries(out)).toEqual(said());
      expect(await rust("preload", { env })).toBe(said());
    }
  });

  test("broad cwd and the path a device may name", async () => {
    const home = dir("broad/home");
    dir("broad/home/proj");
    symlinkSync(home, join(scratch, "broad/link"));
    const cwds = ["", "/", "//", home, home + "/", join(scratch, "broad"), join(scratch, "broad/link"), join(home, "proj"), home + "x", "/tmp", ".", "..", "~", "~/proj", "~/nope", "~x", "/etc/.."];
    for (const cwd of cwds) {
      for (const h of [home, "", "/"]) {
        expect({ cwd, h, v: await rust("broad", { cwd, home: h }) }).toEqual({ cwd, h, v: said() });
        const projects = [join(home, "proj"), "~/nope"];
        expect({ cwd, h, v: await rust("clientPath", { cwd, home: h, projects }) }).toEqual({ cwd, h, v: said() });
      }
    }
  });

  test("erasable folders", async () => {
    const entries = [
      "", " ", "rel", "./a", "/", "//", "/.", "/a/..", "/a/../b", "/a b", "/a;b", "/a$b", "/a\\b", "/a*", "/a\u00a0b", "/a\u0085b", "/a\u0001", "/a:b", "/a/./b/", "//srv//x",
      "/home/me", "/home/me/", "/home", "/home/me/x", "/home/me/.wt", "/home/me/.wt/", "/srv/data", "C:/", "C:/x/y", "c:/Users/me", "C:/Users", "C:/a b", "C:/a:b", "C:", " /srv/x ",
    ];
    const facts = [
      { home: "/home/me", worktreeRoot: "/home/me/.wt" },
      { home: "C:\\Users\\me", worktreeRoot: "C:\\Users\\me\\wt" },
      { home: "relative", worktreeRoot: "relative" },
      { home: "/home/me", worktreeRoot: null },
    ];
    for (const f of facts) {
      for (const raw of entries) {
        expect({ raw, f, v: await rust("judge", { raw, ...f }) }).toEqual({ raw, f, v: said() });
      }
      for (const raw of ["/srv/a,/srv/a/\n/srv/b", "/srv/a,rel", " , \n", "/srv/a"]) {
        expect(await rust("normalize", { raw, ...f })).toBe(said());
        expect(await rust("split", { raw })).toEqual(said());
      }
    }
    for (const prev of [null, "", "/srv", "/srv/a\n/srv/b", "C:/X"]) {
      for (const next of [null, "/srv/a", "/srv", "/srvx", "c:/x/y", "/srv/a/../.."]) {
        expect({ prev, next, v: await rust("widens", { prev, next }) }).toEqual({ prev, next, v: said() });
      }
    }
  });

  test("protected app data", async () => {
    const home = "/h/me";
    const paths = [
      "/", "/h", home, home + "/proj", home + "/Library", home + "/Library/Logs", home + "/Library/Logs/x", home + "/Library/Containers", home + "/Library/Containers/app/d",
      home + "/Library/Group Containers/g", home + "/Library/Mail", home + "/library/mail", home + "/Libraryx", home + "/Pictures/A.photoslibrary", home + "/Pictures/A.PHOTOSLIBRARY/x",
      home + "/Pictures/Photo Booth Library", home + "/proj/.topics-secrets/x", "/p/.TOPICS-SECRETS", "/p/Old.musiclibrary/sub", "/p/Library/x",
    ];
    for (const d of paths) {
      for (const root of paths) {
        for (const h of [home, ""]) {
          const bun = said();
          expect({ d, root, h, v: await rust("protected", { dir: d, root, home: h }) }).toEqual({ d, root, h, v: bun });
        }
      }
    }
  }, 60_000);

  test("upload allowlist, messages included", async () => {
    const inputs = [
      {},
      { mediaDirs: ["/h/media", " /h/media/ ", "", "/"], uploadsDir: "/h/up", projectPaths: ["rel/p", "/h/p/../q"], extraRoots: ["/x"] },
      { uploadsDir: "" },
    ];
    for (const input of inputs) {
      const roots = said();
      expect(await rust("uploadRoots", input)).toEqual(roots);
      for (const path of ["/h/media", "/h/media/a.png", "/h/media-stolen/s", "/h/q/x", "/etc/passwd"]) {
        expect(await rust("uploadCheck", { path, roots })).toEqual(said());
      }
    }
    for (const raw of [null, "", "/a:/b", " : /a : ", "C:/x"]) expect(await rust("extraRoots", { raw })).toEqual(said());
  });

  test("runtime state migration", async () => {
    const seed = (name: string) => {
      const d = dir(name);
      for (const f of ["swap-freeze.json", "mem-samples.json", "vapid-keys.json", "direct-endpoints.json", "other.json"]) writeFileSync(join(d, f), f);
      mkdirSync(join(d, ".state"), { recursive: true });
      writeFileSync(join(d, ".state/swap-freeze.json"), "live");
      return d;
    };
    const listing = (d: string) => [readdirSync(d).sort(), readdirSync(join(d, ".state")).sort().map((f) => [f, readFileSync(join(d, ".state", f), "utf8")])];
    const b = seed("state-rust");
    const bun = await said<{ answer: unknown; listing: unknown }>();
    expect(await rust("migrate", { dir: b })).toEqual(bun.answer as never);
    expect(listing(b)).toEqual(bun.listing as never);
    // `.state` is a file: every move fails and is reported.
    const broken = (n: string) => {
      const path = dir(n);
      writeFileSync(join(path, ".state"), "");
      writeFileSync(join(path, "mem-samples.json"), "x");
      return path;
    };
    const d = broken("state-broken-rust");
    const errors = await said<string[]>();
    const out = await rust("migrate", { dir: d });
    // The text after the colon is the runtime's own error message.
    const head = (l: string) => l.slice(0, l.indexOf(".state/:") + 8);
    expect(out.moved).toEqual([]);
    expect(out.lines.map(head)).toEqual(errors.map(head));
  });
});

describe("tree, text and answers", () => {
  test("the file tree of the native walk", async () => {
    const root = dir("tree");
    for (const d of ["src/deep/deeper", "node_modules/x", "ignored", "Pictures/A.photoslibrary/inside", ".git", "target"]) mkdirSync(join(root, d), { recursive: true });
    for (const f of ["b.txt", "A.txt", "src/c.ts", "src/deep/d.log", "src/deep/deeper/e", ".DS_Store", "ignored/f", "skip.log"]) writeFileSync(join(root, f), f);
    writeFileSync(join(root, ".gitignore"), "ignored/\nskip.log\n");
    writeFileSync(join(root, "src/.gitignore"), "*.log\n");
    utimesSync(join(root, "b.txt"), new Date(1_700_000_000_123), new Date(1_700_000_000_123));
    // Both list a folder in the order the file system gives, which is not stable across walks.
    const sorted = (nodes: any[]): any[] => [...nodes].sort((a, b) => (a.name < b.name ? -1 : 1)).map((n) => (n.children ? { ...n, children: sorted(n.children) } : n));
    // The times of the files made just now are this run's; `b.txt` has a set one.
    const listed = (nodes: any[]): any[] => sorted(nodes).map(function timeless(n: any): any {
      const out = n.name === "b.txt" ? { ...n } : Object.fromEntries(Object.entries(n).filter(([k]) => !/mtime|modified/i.test(k)));
      return out.children ? { ...out, children: out.children.map(timeless) } : out;
    });
    for (const depth of [1, 2, 5]) {
      expect(listed(await rust("tree", { root, depth, home: scratch }))).toEqual(said());
    }
    expect(await rust("tree", { root: join(root, "nope"), depth: 2, home: scratch })).toEqual(said());
    expect(said()).toBe(13);
    const calls = [[200, 0], [200.5, 1], [900, 2], [900, 60_001]];
    const lines = await said<string[]>();
    expect(await rust("slowLog", { calls })).toEqual(lines);
  }, 30_000);

  test("cuts by code point and by unit", async () => {
    for (const s of ["", "abc", "a😀b", "😀😀", "è😀e"]) {
      for (let n = 0; n < 7; n++) {
        expect({ s, n, v: await rust("cut", { s, n }) }).toEqual({ s, n, v: said() });
      }
    }
  });

  test("the change logger", async () => {
    const calls: [string, string | null, number][] = [["a", "x", 0], ["a", "x", 5], ["b", "x", 6], ["a", "y", 7], ["a", null, 8], ["a", "y", 9], ["a", "", 10], ["a", "y", 11], ["a", "y", 111]];
    const lines = await said<string[]>();
    expect(await rust("changeLog", { calls, heartbeat: 100 })).toEqual(lines);
  });

  test("conditional JSON: status, headers and the tag of Bun.hash", async () => {
    const sizes = [0, 1, 3, 4, 7, 8, 15, 16, 17, 31, 32, 47, 48, 49, 63, 64, 95, 96, 97, 143, 144, 145, 1000, 100_003];
    for (const size of sizes) {
      const data = { d: Array.from({ length: size }, (_, i) => String.fromCharCode(33 + ((i * 31) % 90))).join("") };
      for (const value of [data, data.d]) {
        const body = JSON.stringify(value);
        const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
        const etag = await said<string>();
        for (const inm of [undefined, etag, '"other"']) {
          const bun = await said<{ status: number; headers: Record<string, string>; body: string }>();
          const out = await rust("conditional", { body, inm });
          expect(out.status).toBe(bun.status);
          for (const [k, v] of Object.entries(out.headers)) expect(bun.headers[k.toLowerCase()]).toBe(v as string);
          expect(sha(out.body)).toBe(bun.body);
        }
      }
    }
  });

  test("the playwright manifest and the installed entry", async () => {
    expect(await rust("manifest")).toEqual(said());
    // Bun exposes the entry only through the import it makes.
    const manifests = [
      '{"exports":{".":{"import":"./index.mjs","require":"./index.js"}}}',
      '{"exports":{".":"./index.js"}}',
      '{"exports":"./index.mjs"}',
      '{"exports":{".":{"types":"./x"}},"main":"index.js"}',
      '{"main":"index.js"}',
      '{"exports":{".":{"import":{"deep":1}}},"main":"index.js"}',
      "{",
      "{}",
      '{"main":"missing.js"}',
    ];
    for (const [i, manifest] of manifests.entries()) {
      const deps = dir(`pw-${i}`);
      const pkg = join(deps, "node_modules/playwright-core");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), manifest);
      writeFileSync(join(pkg, "index.js"), "");
      writeFileSync(join(pkg, "index.mjs"), "");
      const loaded = await said<string | null>();
      expect({ manifest, v: await rust("playwrightEntry", { dir: deps }) }).toEqual({ manifest, v: loaded });
    }
  });
});

describe("chrome cookies", () => {
  const password = "fixture-password";
  const home = () => join(scratch, "cookie-home");

  beforeAll(() => {
    const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
    const encrypt = (value: string, host?: string, prefix = "v10") => {
      const plain = Buffer.concat([host ? createHash("sha256").update(host).digest() : Buffer.alloc(0), Buffer.from(value)]);
      const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
      return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
    };
    const future = 13_600_000_000_000_000;
    const rows: [string, string, string, Buffer, number, number, number, number][] = [
      [".example.com", "sid", "/", encrypt("secret", ".example.com"), future, 1, 1, 0],
      ["example.com", "old", "p", encrypt("v"), 12_000_000_000_000_000, 0, 1, 2],
      ["a.example.com", "none-insecure", "", encrypt("x"), 0, 0, 0, 0],
      ["a.example.com", "lax", "/a", encrypt("y"), 0, 1, 0, 1],
      ["a.example.com", "empty", "/", encrypt(""), 0, 1, 0, -1],
      ["a.example.com", "v20", "/", encrypt("z", undefined, "v20"), 0, 1, 1, -1],
      ["a.example.com", "plain", "/", Buffer.alloc(0), 0, 1, 1, -1],
      ["a.example.com", "short", "/", Buffer.from("v10abc"), 0, 1, 1, -1],
      ["a.example.com", "bare", "/", Buffer.from("v10"), 0, 1, 0, -1],
      ["notexample.com", "other", "/", encrypt("no"), future, 1, 1, -1],
    ];
    const write = (relative: string, take: number) => {
      const path = join(home(), relative);
      mkdirSync(join(path, ".."), { recursive: true });
      const db = new Database(path);
      db.run("CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, encrypted_value BLOB, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)");
      for (const row of rows.slice(0, take)) db.run("INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?)", row);
      db.close();
    };
    write("Library/Application Support/Google/Chrome/Default/Cookies", rows.length);
    write("Library/Application Support/Google/Chrome/Profile 2/Network/Cookies", 2);
    write("Library/Application Support/Arc/User Data/Default/Cookies", 4);
    const broken = join(home(), "Library/Application Support/Vivaldi/Default");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "Cookies"), "not a database at all, only text padding ".repeat(40));
    // Stand-ins for the two system tools Bun runs.
    const tools = dir("cookie-tools");
    executable(join(tools, "security"), `#!/bin/sh\necho "${password}"\n`);
    executable(join(tools, "sqlite3"), `#!${process.execPath}\nimport { Database } from "bun:sqlite";\nconst [, db, sql] = process.argv.slice(2);\nconst rows = new Database(db).query(sql).all();\nif (rows.length) console.log(JSON.stringify(rows));\n`);
  });


  test("list, decrypt and scan, refusals included", async () => {
    const cases = [
      { domains: ["example.com"], profile: "Default", browser: "chrome" },
      { domains: ["a.example.com"], profile: "Default", browser: "nope" },
      { domains: ["exam'ple.com"], profile: "Profile 2", browser: "chrome" },
      { domains: ["missing.org"], profile: "Default", browser: "arc" },
      { domains: ["example.com"], profile: "../x", browser: "dia" },
      { domains: ["ü", "!!"], profile: "Default", browser: "chrome" },
      { domains: [] as string[], profile: "", browser: "chrome" },
    ];
    for (const c of cases) {
      expect({ c, v: await rust("cookieList", { ...c, home: home() }) }).toEqual({ c, v: said() });
      expect({ c, v: await rust("cookieDecrypt", { ...c, home: home(), password }) }).toEqual({ c, v: said() });
    }
    for (const [domains, profile] of [[["example.com"], undefined], [["example.com"], "Profile 2"], [["zzz"], undefined], [["é"], undefined]] as const) {
      const bun = said();
      expect(await rust("cookieScan", { domains, profile, home: home() })).toEqual(bun);
    }
    expect(existsSync(home())).toBe(true);
  }, 120_000);
});

describe("moondream", () => {

  /** A parse error carries the engine's own message: compared up to it. */
  const cut = (out: any) => {
    if (typeof out?.error === "string" && out.error.startsWith("Moondream response parse error:") && !out.error.includes("null is not")) return { error: "parse", details: {} };
    return out;
  };

  test("point, describe, budget, refunds and failures", async () => {
    const viewport = { width: 1000, height: 500 };
    const point = (body: string, status = 200, more: object = {}) => ({ kind: "point", contextId: "c", imageBase64: "aGk=", description: "button", viewport, reply: { status, body }, ...more });
    const describeStep = (body: string, status = 200, more: object = {}) => ({ kind: "describe", contextId: "c", imageBase64: "aGk=", reply: { status, body }, ...more });
    const sequences = [
      { env: {}, steps: [point("{}"), describeStep("{}"), point("{}", 200, { viewport: { width: 0, height: 5 } })] },
      {
        env: { MOONDREAM_API_KEY: "k" },
        steps: [
          point('{"points":[{"x":0.1234,"y":0.5},{"x":"a","y":1},null,{"x":0.0005,"y":0.001}]}', 200, { mime: "image/png" }),
          point("{}"), point("not json"), point("null"), point("denied", 401), point("slow down", 429), point("boom", 500),
          point("", 200, { reply: { networkError: "socket hang up" } }),
          describeStep('{"answer":"yes"}', 200, { question: "is it?" }),
          describeStep('{"caption":"a page"}', 200, { question: "  ", length: "short" }),
          describeStep('{"caption":null}'), describeStep('{"caption":0}'), describeStep('{"caption":4}'), describeStep("null"), describeStep("nope"), describeStep("x", 403),
        ],
      },
      { env: { MOONDREAM_API_KEY: "k", MOONDREAM_MAX_CALLS_PER_TASK: "2.9" }, steps: [point('{"points":[]}'), point("no", 401), describeStep('{"caption":"c"}'), point("{}"), describeStep("{}"), { kind: "reset", contextId: "c" }, point('{"points":[]}')] },
      { env: { MOONDREAM_API_KEY: "k", MOONDREAM_MAX_CALLS_PER_TASK: "-1" }, steps: [point('{"points":[]}')] },
      { env: { MOONDREAM_API_KEY: "k", MOONDREAM_MAX_CALLS_PER_TASK: "0x3" }, steps: [point('{"points":[]}')] },
    ];
    for (const { env, steps } of sequences) {
      const bun = await said<any[]>();
      const got = (await rust("moondream", { env, steps })).map((r: any) => ({ ...r, out: cut(r.out) }));
      expect(got).toEqual(bun);
    }
  });

  test("clamping of looping vision text, and the status messages", async () => {
    const texts = [
      "", "   ", "short text", "a\r\na\r\na\r\na\r\nb", "the the the the the the the the the", "one two three one two three one two three one two three one two three end",
      "x\n".repeat(500), "word ".repeat(3000), Array.from({ length: 900 }, (_, i) => `w${i}`).join(" "), "😀 ".repeat(5) + "abc ".repeat(3) + "d e f g h",
      Array.from({ length: 20_000 }, (_, i) => `t${i % 97}x${i}`).join(" "),
    ];
    for (const raw of texts) {
      for (const max of [2000, 25]) expect(await rust("clamp", { raw, max })).toBe(said());
    }
    for (const status of [401, 403, 429, 500]) expect(await rust("visionMessage", { status, tool: "browser_point" })).toBe(said());
  }, 30_000);
});
