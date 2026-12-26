/**
 * Parity of the `machine` area: Bun's code and the Rust translation answer the
 * same inputs, error cases included.
 *
 *   bun test ./native/server-agents-around/parity-machine.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../..");
const server = (path: string) => join(REPO, "server", path);

// The app settings live in the database: the test hands its own value over.
const realSettings = await import(server("services/app-settings"));
let storedBins: string | null | undefined;
const original = { ...realSettings };
mock.module(server("services/app-settings"), () => ({
  ...original,
  getAppSettings: () => (storedBins === undefined ? original.getAppSettings() : { ...original.getAppSettings(), agentBinPaths: storedBins }),
  updateAppSettings: (patch: any) => {
    if (storedBins === undefined) return original.updateAppSettings(patch);
    storedBins = patch.agentBinPaths;
    return { agentBinPaths: storedBins };
  },
}));

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "parity-machine-")));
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

/** Runs Bun code in a fresh process: `os.homedir()` and module constants are read once. */
function inBun(env: Record<string, string>, code: string): any {
  const file = join(scratch, `probe-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, `const server = (p: string) => ${JSON.stringify(join(REPO, "server") + "/")} + p;\nconst out = await (async () => { ${code} })();\nprocess.stdout.write("\\n@@" + JSON.stringify(out ?? null));\n`);
  const run = Bun.spawnSync([process.execPath, file], { env, stdout: "pipe", stderr: "pipe" });
  const text = run.stdout.toString();
  if (!text.includes("@@")) throw new Error(run.stderr.toString());
  return JSON.parse(text.slice(text.lastIndexOf("@@") + 2));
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
    const { expandHome } = await import(server("lib/expand-home"));
    const { homedir } = await import("node:os");
    for (const input of ["~", " ~ ", "~/a b", "~\\x", "~other", "", "  ", "/x ", "a/~", "\ufeff~/x\u00a0"]) {
      expect(await rust("expandHome", { input, home: homedir() })).toBe(expandHome(input));
    }
  });

  test("the stored bin paths, malformed values included", async () => {
    const bins = await import(server("lib/agent-bin-paths"));
    const stored = [null, "", "{", "[]", "3", "null", '{"codex":"  /a ","nope":"/b","muse":"","gemini":7}', '{"muse":"/m","codex":"/c"}'];
    for (const raw of stored) {
      storedBins = raw;
      expect(await rust("binPaths", { raw })).toEqual(bins.readAgentBinPaths());
      for (const [id, path] of [["codex", " /new "], ["muse", null], ["kimi-code", "/k"]] as const) {
        storedBins = raw;
        bins.writeAgentBinPath(id, path);
        expect(await rust("writeBinPath", { raw, id, path })).toBe(storedBins);
      }
    }
    storedBins = undefined;
  });

  test("the resolver order: settings, env, PATH, known places", async () => {
    const { createBinResolver } = await import(server("lib/cli-bin"));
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
    // `Bun.which` reads the PATH the process started with: hand it the case's one.
    const realWhich = Bun.which;
    for (const c of cases) {
      for (const posixPaths of [[known!], ["/gone"]]) {
        storedBins = c.raw;
        process.env.TOPICS_TEST_FAKE_CLI_BIN = c.envBin;
        Bun.which = ((n: string) => realWhich(n, { PATH: c.path })) as typeof Bun.which;
        const bun = createBinResolver({ agentId: "muse", binary: name, envVar: "TOPICS_TEST_FAKE_CLI_BIN", windowsDirs: [], posixPaths }).resolve();
        Bun.which = realWhich;
        const out = await rust("resolve", { raw: c.raw, posixPaths, env: { TOPICS_TEST_FAKE_CLI_BIN: c.envBin, PATH: c.path, HOME: scratch } });
        expect(out).toBe(bun);
      }
    }
    expect(onPath).toBeDefined();
    delete process.env.TOPICS_TEST_FAKE_CLI_BIN;
    storedBins = undefined;
  });

  test("detectAgents on a machine with some agents installed", async () => {
    const home = dir("detect-home");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    const path = dir("detect-path");
    executable(join(home, ".local/bin/muse"));
    executable(join(path, "opencode"));
    const env = { HOME: home, PATH: path };
    const bun = inBun(env, `const { detectAgents } = await import(server("lib/detect-agents")); return detectAgents();`);
    const found = Object.fromEntries(bun.map((a: any) => [a.id, a.path]));
    const out = await rust("detect", { env, raw: null, others: { claude: found["claude-code"], codex: found.codex, kimi: found["kimi-code"] } });
    expect(out).toEqual(bun);
    expect(found.opencode).toBe(join(path, "opencode"));
    expect(found.muse).toBe(join(home, ".local/bin/muse"));
  }, 30_000);
});

describe("environment and folders", () => {
  test("agentBaseEnv", async () => {
    const { agentBaseEnv, pwPreloadPath } = await import(server("lib/agent-env"));
    const home = dir("env-home");
    mkdirSync(join(home, ".claude/setup/shared/pw-offload"), { recursive: true });
    writeFileSync(join(home, ".claude/setup/shared/pw-offload/preload.cjs"), "");
    const base = { PATH: "/bin", LANG: "", ANTHROPIC_API_KEY: "k", TOPICS_LICENSE_TOKEN: "t", NODE_OPTIONS: "--x", OS: "o", "ProgramFiles(x86)": "p", AUTH_X: "a" };
    for (const env of [base, { ...base, HOME: home }, { ...base, HOME: home, PW_OFFLOAD: "off" }, { HOME: home + "/" }, { HOME: "" }]) {
      const out = await rust("agentEnv", { env });
      const bun = agentBaseEnv(env as any);
      expect(Object.entries(out)).toEqual(Object.entries(bun));
      expect(await rust("preload", { env })).toBe(pwPreloadPath(env as any));
    }
  });

  test("broad cwd and the path a device may name", async () => {
    const { isBroadCwd, isClientProjectPathAccepted } = await import(server("lib/broad-cwd"));
    const home = dir("broad/home");
    dir("broad/home/proj");
    symlinkSync(home, join(scratch, "broad/link"));
    const cwds = ["", "/", "//", home, home + "/", join(scratch, "broad"), join(scratch, "broad/link"), join(home, "proj"), home + "x", "/tmp", ".", "..", "~", "~/proj", "~/nope", "~x", "/etc/.."];
    for (const cwd of cwds) {
      for (const h of [home, "", "/"]) {
        expect({ cwd, h, v: await rust("broad", { cwd, home: h }) }).toEqual({ cwd, h, v: isBroadCwd(cwd, h) });
        const projects = [join(home, "proj"), "~/nope"];
        const inProject = (p: string) => (projects.includes(p) ? p : null);
        expect({ cwd, h, v: await rust("clientPath", { cwd, home: h, projects }) }).toEqual({ cwd, h, v: isClientProjectPathAccepted(cwd, inProject, h) });
      }
    }
  });

  test("erasable folders", async () => {
    const m = await import(server("lib/deletable-folders"));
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
        expect({ raw, f, v: await rust("judge", { raw, ...f }) }).toEqual({ raw, f, v: m.judgeErasableFolder(raw, f) });
      }
      for (const raw of ["/srv/a,/srv/a/\n/srv/b", "/srv/a,rel", " , \n", "/srv/a"]) {
        expect(await rust("normalize", { raw, ...f })).toBe(m.normalizeErasableFolders(raw, f));
        expect(await rust("split", { raw })).toEqual(m.splitErasableFolders(raw));
      }
    }
    for (const prev of [null, "", "/srv", "/srv/a\n/srv/b", "C:/X"]) {
      for (const next of [null, "/srv/a", "/srv", "/srvx", "c:/x/y", "/srv/a/../.."]) {
        expect({ prev, next, v: await rust("widens", { prev, next }) }).toEqual({ prev, next, v: m.widensErasableFolders(prev, next) });
      }
    }
  });

  test("protected app data", async () => {
    const m = await import(server("lib/protected-app-data"));
    const home = "/h/me";
    const paths = [
      "/", "/h", home, home + "/proj", home + "/Library", home + "/Library/Logs", home + "/Library/Logs/x", home + "/Library/Containers", home + "/Library/Containers/app/d",
      home + "/Library/Group Containers/g", home + "/Library/Mail", home + "/library/mail", home + "/Libraryx", home + "/Pictures/A.photoslibrary", home + "/Pictures/A.PHOTOSLIBRARY/x",
      home + "/Pictures/Photo Booth Library", "/p/Old.musiclibrary/sub", "/p/Library/x",
    ];
    for (const d of paths) {
      for (const root of paths) {
        for (const h of [home, ""]) {
          const bun = { walk: m.isProtectedFromWalk(d, root, h), root: m.isProtectedRoot(d, root, h), reaches: m.reachesProtectedAppData(d, h), excludes: m.protectedDirExcludes(d, h) };
          expect({ d, root, h, v: await rust("protected", { dir: d, root, home: h }) }).toEqual({ d, root, h, v: bun });
        }
      }
    }
  }, 60_000);

  test("upload allowlist, messages included", async () => {
    const m = await import(server("lib/upload-allowlist"));
    const inputs = [
      {},
      { mediaDirs: ["/h/media", " /h/media/ ", "", "/"], uploadsDir: "/h/up", projectPaths: ["rel/p", "/h/p/../q"], extraRoots: ["/x"] },
      { uploadsDir: "" },
    ];
    for (const input of inputs) {
      const roots = m.uploadAllowedRoots(input);
      expect(await rust("uploadRoots", input)).toEqual(roots);
      for (const path of ["/h/media", "/h/media/a.png", "/h/media-stolen/s", "/h/q/x", "/etc/passwd"]) {
        expect(await rust("uploadCheck", { path, roots })).toEqual(m.checkUploadPath(path, roots));
      }
    }
    for (const raw of [null, "", "/a:/b", " : /a : ", "C:/x"]) expect(await rust("extraRoots", { raw })).toEqual(m.parseExtraRoots(raw));
  });

  test("runtime state migration", async () => {
    const m = await import(server("lib/runtime-state"));
    const seed = (name: string) => {
      const d = dir(name);
      for (const f of ["swap-freeze.json", "mem-samples.json", "vapid-keys.json", "direct-endpoints.json", "other.json"]) writeFileSync(join(d, f), f);
      mkdirSync(join(d, ".state"), { recursive: true });
      writeFileSync(join(d, ".state/swap-freeze.json"), "live");
      return d;
    };
    const listing = (d: string) => [readdirSync(d).sort(), readdirSync(join(d, ".state")).sort().map((f) => [f, readFileSync(join(d, ".state", f), "utf8")])];
    const [a, b] = [seed("state-bun"), seed("state-rust")];
    const lines: string[] = [];
    const moved = m.migrateRootStateFiles(a, (l: string) => lines.push(l));
    expect(await rust("migrate", { dir: b })).toEqual({ moved, lines });
    expect(listing(b)).toEqual(listing(a));
    // `.state` is a file: every move fails and is reported.
    const [c, d] = ["state-broken-bun", "state-broken-rust"].map((n) => {
      const path = dir(n);
      writeFileSync(join(path, ".state"), "");
      writeFileSync(join(path, "mem-samples.json"), "x");
      return path;
    });
    const errors: string[] = [];
    expect(m.migrateRootStateFiles(c!, (l: string) => errors.push(l))).toEqual([]);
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
    const { walkFileTree, createFileTreeSlowLogger, HEAVY_DIRS } = await import(server("lib/file-tree"));
    // Both list a folder in the order the file system gives, which is not stable across walks.
    const sorted = (nodes: any[]): any[] => [...nodes].sort((a, b) => (a.name < b.name ? -1 : 1)).map((n) => (n.children ? { ...n, children: sorted(n.children) } : n));
    for (const depth of [1, 2, 5]) {
      expect(sorted(await rust("tree", { root, depth, home: scratch }))).toEqual(sorted(await walkFileTree(root, depth)));
    }
    expect(await rust("tree", { root: join(root, "nope"), depth: 2, home: scratch })).toEqual(await walkFileTree(join(root, "nope"), 2));
    expect(HEAVY_DIRS.size).toBe(13);
    const calls = [[200, 0], [200.5, 1], [900, 2], [900, 60_001]];
    const lines: string[] = [];
    let at = 0;
    const log = createFileTreeSlowLogger({ now: () => at, log: (l: string) => lines.push(l) });
    for (const [ms, now] of calls) {
      at = now!;
      log(ms!);
    }
    expect(await rust("slowLog", { calls })).toEqual(lines);
  }, 30_000);

  test("cuts by code point and by unit", async () => {
    const m = await import(server("lib/code-points"));
    for (const s of ["", "abc", "a😀b", "😀😀", "è😀e"]) {
      for (let n = 0; n < 7; n++) {
        expect({ s, n, v: await rust("cut", { s, n }) }).toEqual({ s, n, v: [m.sliceCodePoints(s, n), m.headUnits(s, n), m.tailUnits(s, n)] });
      }
    }
  });

  test("the change logger", async () => {
    const { createChangeLogger } = await import(server("lib/log-on-change"));
    const calls: [string, string | null, number][] = [["a", "x", 0], ["a", "x", 5], ["b", "x", 6], ["a", "y", 7], ["a", null, 8], ["a", "y", 9], ["a", "", 10], ["a", "y", 11], ["a", "y", 111]];
    const lines: string[] = [];
    let at = 0;
    const log = createChangeLogger((l: string) => lines.push(l), () => at, 100);
    for (const [key, text, now] of calls) {
      at = now;
      log(key, text);
    }
    expect(await rust("changeLog", { calls, heartbeat: 100 })).toEqual(lines);
  });

  test("conditional JSON: status, headers and the tag of Bun.hash", async () => {
    const { conditionalJson } = await import(server("lib/conditional-json"));
    const sizes = [0, 1, 3, 4, 7, 8, 15, 16, 17, 31, 32, 47, 48, 49, 63, 64, 95, 96, 97, 143, 144, 145, 1000, 100_003];
    for (const size of sizes) {
      const data = { d: Array.from({ length: size }, (_, i) => String.fromCharCode(33 + ((i * 31) % 90))).join("") };
      for (const value of [data, data.d]) {
        const body = JSON.stringify(value);
        const first = conditionalJson(new Request("http://x/"), value);
        for (const inm of [undefined, first.headers.get("etag")!, '"other"']) {
          const bun = conditionalJson(new Request("http://x/", inm ? { headers: { "if-none-match": inm } } : {}), value);
          const out = await rust("conditional", { body, inm });
          expect(out.status).toBe(bun.status);
          for (const [k, v] of Object.entries(out.headers)) expect(bun.headers.get(k)).toBe(v as string);
          expect(out.body).toBe(await bun.text());
        }
      }
    }
  });

  test("the playwright manifest and the installed entry", async () => {
    const m = await import(server("lib/playwright-loader"));
    expect(await rust("manifest")).toEqual(m.browserDepsManifest());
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
      let loaded: string | null = null;
      const load = m.createPlaywrightLoader({
        importDefault: async () => { throw new Error("Cannot find package 'playwright-core'"); },
        importFrom: async (url: string) => { loaded = new URL(url).pathname; return {} as any; },
        install: async () => 0,
        depsDir: deps,
        log: () => {},
      });
      await load().catch(() => {});
      expect({ manifest, v: await rust("playwrightEntry", { dir: deps }) }).toEqual({ manifest, v: loaded });
    }
  });
});

describe("chrome cookies", () => {
  const password = "fixture-password";
  const home = () => join(scratch, "cookie-home");
  let env: Record<string, string>;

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
    env = { HOME: home(), PATH: `${tools}:${process.env.PATH}`, TMPDIR: tmpdir() };
  });

  const call = (fn: string, args: string) =>
    inBun(env, `const m = await import(server("integrations/chrome-cookies")); try { return await m.${fn}(${args}); } catch (e) { return { thrown: e.message }; }`);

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
      const args = JSON.stringify(c);
      expect({ c, v: await rust("cookieList", { ...c, home: home() }) }).toEqual({ c, v: call("listChromeCookieHosts", args) });
      expect({ c, v: await rust("cookieDecrypt", { ...c, home: home(), password }) }).toEqual({ c, v: call("decryptChromeCookies", args) });
    }
    for (const [domains, profile] of [[["example.com"], undefined], [["example.com"], "Profile 2"], [["zzz"], undefined], [["é"], undefined]] as const) {
      const bun = call("scanAllBrowsersDryRun", `${JSON.stringify(domains)}, ${profile ? JSON.stringify(profile) : "undefined"}`);
      expect(await rust("cookieScan", { domains, profile, home: home() })).toEqual(bun);
    }
    expect(existsSync(home())).toBe(true);
  }, 120_000);
});

describe("moondream", () => {
  const realFetch = globalThis.fetch;
  const saved = { key: process.env.MOONDREAM_API_KEY, max: process.env.MOONDREAM_MAX_CALLS_PER_TASK };
  afterAll(() => {
    globalThis.fetch = realFetch;
    for (const [name, v] of [["MOONDREAM_API_KEY", saved.key], ["MOONDREAM_MAX_CALLS_PER_TASK", saved.max]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });

  /** A parse error carries the engine's own message: compared up to it. */
  const cut = (out: any) => {
    if (typeof out?.error === "string" && out.error.startsWith("Moondream response parse error:") && !out.error.includes("null is not")) return { error: "parse", details: {} };
    return out;
  };

  test("point, describe, budget, refunds and failures", async () => {
    const m = await import(server("integrations/moondream-client"));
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
      delete process.env.MOONDREAM_API_KEY;
      delete process.env.MOONDREAM_MAX_CALLS_PER_TASK;
      Object.assign(process.env, env);
      m.resetMoondreamCounter("c");
      const bun: any[] = [];
      for (const step of steps as any[]) {
        let sent: unknown = null;
        globalThis.fetch = (async (url: string, init: any) => {
          sent = { url, headers: init.headers, body: init.body };
          if (step.reply.networkError) throw new Error(step.reply.networkError);
          return new Response(step.reply.body, { status: step.reply.status });
        }) as any;
        let out: any = null;
        try {
          if (step.kind === "point") out = await m.pointObject(step);
          else if (step.kind === "describe") out = await m.describeImage(step);
          else m.resetMoondreamCounter(step.contextId);
        } catch (e: any) {
          // The engine appends the expression it was evaluating to some messages.
          out = { thrown: `TypeError: ${e.message.replace(/\. \(In .*$/s, "")}` };
        }
        if (out?.details !== undefined && String(out.error).includes("network error")) out.details = {};
        bun.push(JSON.parse(JSON.stringify({ out: cut(out), sent })));
      }
      const got = (await rust("moondream", { env, steps })).map((r: any) => ({ ...r, out: cut(r.out) }));
      expect(got).toEqual(bun);
    }
  });

  test("clamping of looping vision text, and the status messages", async () => {
    const m = await import(server("integrations/moondream-client"));
    const texts = [
      "", "   ", "short text", "a\r\na\r\na\r\na\r\nb", "the the the the the the the the the", "one two three one two three one two three one two three one two three end",
      "x\n".repeat(500), "word ".repeat(3000), Array.from({ length: 900 }, (_, i) => `w${i}`).join(" "), "😀 ".repeat(5) + "abc ".repeat(3) + "d e f g h",
      Array.from({ length: 20_000 }, (_, i) => `t${i % 97}x${i}`).join(" "),
    ];
    for (const raw of texts) {
      for (const max of [2000, 25]) expect(await rust("clamp", { raw, max })).toBe(m.clampVisionText(raw, max));
    }
    for (const status of [401, 403, 429, 500]) expect(await rust("visionMessage", { status, tool: "browser_point" })).toBe(m.visionApiErrorMessage(status, "browser_point"));
  }, 30_000);
});
