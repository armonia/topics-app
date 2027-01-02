/**
 * @covers RUSTSRV-05
 * The Rust of `src/terminals` against the answers recorded from Bun's terminal
 * code (`parity-terminals.cases.json`), on the same inputs.
 *
 * cargo build --release --manifest-path native/server-agents-around/Cargo.toml
 * bun test native/server-agents-around/parity-terminals.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { recordedCases } from "../recorded";

const scratch = mkdtempSync(join(tmpdir(), "parity-terminals-"));
process.env.DATA_DIR = scratch;
delete process.env.TOPICS_PTY_SOCKET;


const DRIVER = process.env.TOPICS_TERMINALS_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_terminals.exe" : "driver_terminals");
if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-agents-around/Cargo.toml`);
const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
const waiting: Array<(line: string) => void> = [];
createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
const rust = (message: unknown): Promise<any> => new Promise((done) => {
  waiting.push((line) => done(JSON.parse(line)));
  child.stdin!.write(`${JSON.stringify(message)}\n`);
});
afterAll(() => {
  child.stdin!.end();
  rmSync(scratch, { recursive: true, force: true });
});

const said = recordedCases(import.meta.path, { scratch });
const hash = (v: unknown) => Bun.hash(JSON.stringify(v ?? null)).toString(36);


// A small seeded generator: a failure names its seed.
function random(seed: number) {
  let s = seed * 2654435761 % 4294967296 || 1;
  return (n: number) => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s % n;
  };
}

const SEEDS = Number(process.env.TOPICS_FUZZ_SEEDS ?? 3000);

describe("terminal screen", () => {
  const cases: Array<[string, number?, number?, boolean?]> = [
    [""], ["hello"], ["a\r\nb\r\n\r\n\r\n"], ["a\r\n\r\nb   "], ["progress 10%\rprogress 100%"], ["abc\x1b[1;1Hz"],
    ["> one\r\n  two\x1b[1A\r\x1b[2K  one\r\n> two"], ["old\x1b[2J\x1b[Hnew"], ["x".repeat(25), 10, 5], ["a\tb\tc", 20, 3],
    ["\x1b[31mred\x1b[0m plain \x1b]0;title\x07end"], ["1\r\n2\r\n3\r\n4\r\n5", 8, 3], ["\x1b[?1049halt\x1b[?1049lback"], ["main\x1b[?1049hfull screen"],
    ["世界 wide 👍 é é", 30, 2], ["1234567世x", 8, 3], ["\x1b(0lqqk\x1b(B|"], ["\x1b[5;10Hfar", 0, 0], ["abcdef\x1b[3D\x1b[K", 20, 2],
    ["abcdef\x1b[3D\x1b[2P", 20, 2], ["abcdef\x1b[3D\x1b[2@xy", 20, 2], ["a\x1b[5bz", 20, 2], ["top\x1b[2;3r\x1b[3;1Ha\nb\nc", 20, 4],
    ["\x1b7abc\x1b8X\x1b[sdef\x1b[uY"], ["\x1b#8\x1b[2;2Hq", 6, 3], ["\u009b2Cx\u0085y"], ["abc\x1b[?7l" + "z".repeat(20), 8, 2], ["kept  ", 10, 2, false],
    ["\x1b[?6h\x1b[2;4r\x1b[1;1Ho\x1b[3Cp\x1b[10Aq", 12, 6], ["\x1b[4hab\x1b[1GZ\x1b[4l", 10, 2], ["x\x1bcfresh"], ["abc", 1, 3], ["ab\r\ncd", 2, 1],
  ];
  const compare = async (stream: string, cols?: number, rows?: number, trim?: boolean) => {
    expect(await rust({ op: "screen", stream, cols, rows, trim: trim ?? true })).toEqual(said.take<any>(`screen ${hash({ stream, cols, rows, trim })}`));
  };
  test("fixed streams", async () => {
    for (const c of cases) await compare(...c);
  });

  const atoms = [
    "a", "b", " ", "word ", "世", "é", "́", "👍", "\r", "\n", "\r\n", "\b", "\t", "\x1b7", "\x1b8", "\x1bD", "\x1bE", "\x1bM", "\x1bH", "\x1b(0", "\x1b(B",
    "\x0e", "\x0f", "\x1b[s", "\x1b[u", "\x1b[?1049h", "\x1b[?1049l", "\x1b[?47h", "\x1b[?47l", "\x1b[?7l", "\x1b[?7h", "\x1b[?6h", "\x1b[?6l", "\x1b[4h", "\x1b[4l",
    "\x1b[!p", "\x1b[3g", "\x1b[0g", "\x1b]0;t\x07", "\x1b[1;32m", "\x1b[?25l",
  ];
  const finals = "@ABCDEFGHIJKLMPSTXZ`abdefr";
  test("random streams", async () => {
    const failed: unknown[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const next = random(seed);
      const parts: string[] = [];
      for (let i = 0, n = 1 + next(60); i < n; i++) {
        const kind = next(3);
        if (kind === 0) {
          const params = [next(12), next(12)].slice(0, next(3)).join(";");
          parts.push(`\x1b[${params}${finals[next(finals.length)]}`);
        } else parts.push(atoms[next(atoms.length)]!);
      }
      const cols = 2 + next(14), rows = 1 + next(6);
      const stream = parts.join("");
      const theirs = said.take<any>(`stream of seed ${seed}`);
      const ours = await rust({ op: "screen", stream, cols, rows });
      if (!Bun.deepEquals(ours, theirs) && failed.push({ seed, cols, rows, parts, ours, theirs }) >= 6) break;
    }
    expect(failed).toEqual([]);
  }, 120_000);
});

describe("pure decisions", () => {
  const types = [undefined, "shell", "codex", "claude-code", "claude-code-team", "kimi"];
  const inputs = ["", "x", "\x1a", "\x1b\x1a", "a\x1b\x1a\x1ab", "a".repeat(1001), "a".repeat(1000), "é".repeat(501) + "\r",
    "l\r\n".repeat(600) + "\r", "a".repeat(2000) + "\x1b[A", "a".repeat(1200) + "\x7f", "\r", "a\rb".repeat(500), "a".repeat(1200) + "\x1a"];
  test("suspend key and send", async () => {
    for (const type of types) for (const data of inputs) {
      expect(await rust({ op: "suspend", type, data })).toEqual(said.take<any>(`suspend ${type} ${hash(data)}`));
      expect(await rust({ op: "send", type, data })).toEqual(said.take<any>(`send ${type} ${hash(data)}`));
    }
  });
  test("sse", async () => {
    for (const text of ["", ": ping\n\n", ": nudge\n\n", "data: 1\n\n", ": a\ndata: 1\n", "\n\n", "  \n:x", " :x", "﻿: x", "﻿\n\u00a0\n", "x"]) {
      const bytes = [...new TextEncoder().encode(text)];
      expect(await rust({ op: "comment", bytes })).toBe(said.take<any>(`comment ${hash(bytes)}`));
    }
    expect(await rust({ op: "comment" })).toBe(said.take<any>("comment of nothing"));
    expect(await rust({ op: "nudgeDelays" })).toEqual(said.take<any>("nudge delays"));
  });
  test("fseventsd alarm, broken rows included", async () => {
    const path = join(scratch, "alarm.log");
    const now = 2_000_000_000;
    const fresh = `{"ts":${now / 1000 - 1},"allarme":"held"}`;
    const texts = [fresh, `x\n${fresh}\n\n  \n`, `${fresh}\n{"ts":${now / 1000}}`, `{"ts":1,"allarme":"old"}`, `{"ts":"${now}","allarme":"a"}`,
      `{"allarme":"a"}`, `{"ts":${now},"allarme":""}`, `{"ts":${now},"allarme":3}`, "null", "7", "[1]", "not json", "", "x".repeat(9000) + "\n" + fresh, fresh + " ".repeat(9000)];
    const steps = [...texts, fresh, fresh].map((text, i) => ({ path, text, now, seats: i % 7 }));
    expect(await rust({ op: "alarm", steps })).toEqual(said.take<any>("seats under the alarm"));
  });
});

describe("swap freeze ledger", () => {
  const ref = (pid: number) => ({ pid, lstart: `t${pid}` });
  const begin = ["begin", { treeId: "a", sessionKey: "s", frozenAt: 1234, root: ref(10) }];
  const batch = ["addBatch", "a", { groups: [{ pgid: 20, leaderLstart: "t20" }], pids: [ref(11), ref(12)] }];
  const second = ["addBatch", "a", { groups: [], pids: [ref(13)] }];
  const live = [[11, "t11"], [12, "other"], [13, "t13"], [20, "t20"]];
  const v1 = (active: unknown[], counts: unknown[] = []) => JSON.stringify({ v: 1, active, counts, extra: true });
  const scenarios: Array<{ text?: string; ops: unknown[][] }> = [
    { ops: [begin, batch, second, ["bump", ref(10), 5], ["bump", ref(10), 6], ["count", ref(10)], ["count", ref(99)], ["release", "a"]] },
    { ops: [["addBatch", "zz", { groups: [], pids: [] }], begin, begin] },
    { ops: [begin, batch, second, ["thaw", live], ["thaw", live]] },
    { ops: [begin, batch, second, ["thaw", null]] },
    { ops: [["thaw", live]] },
    { ops: [["bump", ref(1), 1], ["bump", ref(2), 1], ["prune", [2]], ["prune", [2]], ["clear"], begin, ["clear"]] },
    { text: "not json", ops: [["count", ref(1)]] },
    { text: '{"v":2,"active":[],"counts":[]}', ops: [["release", "a"]] },
    { text: "null", ops: [] },
    { text: "", ops: [] },
    { text: v1([{ treeId: "a" }]), ops: [["thaw", live]] },
    { text: v1([], [{ root: ref(3), n: 2, lastFrozenAt: 1, more: "kept" }]), ops: [["bump", ref(3), 9]] },
  ];
  test("same results, same file", async () => {
    for (const [n, scenario] of scenarios.entries()) {
      const bun = said.take<any>(`ledger scenario ${n}`);
      const ours = await rust({ op: "ledger", ...scenario });
      // The reason a file does not parse is worded by each JSON parser.
      const trim = (all: string[]) => all.map((l) => l.replace(/unreadable: (?!not a v1).*; nothing/, "unreadable: <why>; nothing"));
      expect({ ...ours, lines: trim(ours.lines) }).toEqual({ ...bun, lines: trim(bun.lines) });
    }
  });
});

describe("fleet", () => {
  test("ps rows and cpu times, junk included", async () => {
    for (const text of ["", "1:00", "02:03.5", "1:02:03", "3-04:05:06", "x", "-1:00", "1-00:00", " 5:00 "]) {
      expect(await rust({ op: "cpuTime", text })).toBe(said.take<any>(`cpu time ${text}`));
    }
    const text = " 1 0 10 0.0 0:01 init\n2 1 20 1.2.3 bad cmd with  spaces\n3 1 30 . 1:00 dot\n4 1 30 5 1:00 \nhead er\n5 1 30 5 1:00 crlf\r\n\n 6 1 7 2 1:00\ta b";
    expect(await rust({ op: "ps", text })).toEqual(said.take<any>("ps rows"));
  });

  test("random tables", async () => {
    for (let seed = 1; seed <= 600; seed++) {
      const next = random(seed);
      const pids = 2 + next(25);
      let ps = "";
      const footprint: Record<string, number> = {}, responsible: Record<string, number> = {}, cwds: Record<string, string> = {}, instant: Record<string, number | null> = {};
      const dirs = ["/p", "/p/a", "/p/a/x", "/q", "/pp", "/"];
      for (let pid = 1; pid <= pids; pid++) {
        ps += `${pid} ${next(pid)} ${next(200000)} ${next(400) / 7} ${next(9)}:${10 + next(40)} c${pid}\n`;
        if (next(3) === 0) footprint[pid] = next(200000);
        if (next(3) === 0) responsible[pid] = 1 + next(pids);
        if (next(2) === 0) cwds[pid] = dirs[next(dirs.length)]!;
        if (next(4) === 0) instant[pid] = next(5) === 0 ? null : next(1000) / 9;
      }
      const pick = () => 1 + next(pids + 2);
      const request: any = {
        ps, footprint,
        roots: Array.from({ length: next(4) }, () => ({ kind: "pty-bridge", pid: pick() })),
        sessions: Array.from({ length: next(4) }, (_, i) => ({ sessionId: `s${i}`, name: `n${i}`, pid: pick(), ...(next(2) ? { topicId: "t" } : {}), ...(next(2) ? { cwd: "/p" } : {}) })),
        scripts: Array.from({ length: next(3) }, () => ({ pid: pick(), childrenOnly: next(2) === 0 })),
        projectPaths: ["/p", "/p/a/", "/q"].slice(0, next(4)),
        cores: [0, 1, 3, 12][next(4)],
        ...(next(2) ? { responsible } : {}), ...(next(2) ? { cwds } : {}), ...(next(2) ? { instant } : {}),
      };
      expect({ seed, usage: await rust({ op: "fleet", ...request }) }).toEqual({ seed, usage: said.take<any>(`fleet of seed ${seed}`) });
    }
  }, 60_000);
});

describe("bridge platform", () => {
  test("every platform, failures included", async () => {
    const psOutput = " 7 1 /r/node_modules/node-pty/prebuilds/x/spawn-helper a\n8 2 /r/node_modules/node-pty/spawn-helper\n9 1 /r/node_modules/node-pty/spawn-helper\n10 1 /r/node-pty/spawn-helper\n11 1 /r/node_modules/node-pty/spawn-helpers";
    const variants = [
      { platform: "linux", manager: "Aqua", vars: [["PATH", "/a:/usr/bin: :/a"]], socket: "/tmp/x.sock", line: '{"type":"pong"}' },
      { platform: "darwin", manager: " Aqua\n", bridgeSession: "", serverSession: "Aqua", vars: [], socket: "/tmp/x", line: "[1]" },
      { platform: "darwin", bridgeSession: "Background", serverSession: "Background", vars: [["PATH", ""]], socket: "a.sock.sock", line: "3" },
      { platform: "win32", bridgeSession: "Aqua", vars: [["Path", "C:\\A;c:\\a"], ["PATH", "z"], ["pAtH", ""]], socket: "\\\\.\\pipe\\topics-pty-bridge-1", line: "null" },
      { platform: "win32", vars: [["PATH", ""], ["Path", "C:\\b"]], socket: "", line: "{bad" },
    ];
    for (const [n, v] of variants.entries()) {
      expect(await rust({ op: "platform", home: "/h", tmp: "/t", psOutput, ...v })).toEqual(said.take<any>(`platform variant ${n}`));
    }
  });
});

describe("routes", () => {
  test("socket path, standalone switches and failure wording", async () => {
    // Where the answer names the folder of the run, it is taken out. The platform is the recording one.
    const variants: Record<string, string>[] = [{}, { DATA_DIR: "/d" }, { TOPICS_DATA_DIR: "/e" }, { DATA_DIR: "", TOPICS_DATA_DIR: "/e" },
      { TOPICS_PTY_SOCKET: "/s/x.sock" }, { TOPICS_EMBEDDED: "1" }, { TOPICS_DISABLE_PTY_BRIDGE: "1" }, { TOPICS_EMBEDDED: "1", TOPICS_PTY_BRIDGE_BIN: "/b" }];
    const here = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(process.cwd(), "<cwd>"));
      for (const env of variants) {
        // The socket's name is a hash of the folder of the run and, when set, the data folder: Bun's rule, applied here.
        const data = env.DATA_DIR || env.TOPICS_DATA_DIR;
        const own = createHash("md5").update(data ? `${process.cwd()}\0${data}` : process.cwd()).digest("hex").slice(0, 8);
        const got = here(await rust({ op: "socket", env, cwd: process.cwd(), platform: "linux" }));
        got.pidPath = got.pidPath.replace(`-${own}.`, "-<folder-hash>.");
        expect(got).toEqual(said.take<any>(`socket under ${JSON.stringify(env)}`));
      }
    for (const f of [{ spawnError: "ENOENT", logLine: "x" }, { logLine: "boom", logOpenError: "e" }, { logOpenError: "EACCES" }, {}, { spawnError: "", logLine: null }]) {
      const input = { ...f, logPath: "/l" };
      expect(await rust({ op: "failure", ...input })).toBe(said.take<any>(`failure ${JSON.stringify(input)}`));
    }
    expect(await rust({ op: "unavailable" })).toEqual(said.take<any>("bridge unavailable"));
  });

  const roster = {
    sessions: [
      { id: "a", name: "A", type: "claude-code", ptyPid: 5, cwd: "/w", topicId: "t1", claudeSessionId: "c1", createdAt: "d", cols: 20, rows: 4 },
      { id: "b", name: "B", type: "shell", ptyPid: 6, cwd: "", createdAt: "d", cols: 80, rows: 24 },
      { id: "c", name: "C", type: "codex", cwd: "/w", parentSessionKey: "p", createdAt: "d", cols: 80, rows: 24 },
      { id: "d", name: "D", type: "claude-code-team", ptyPid: -1, cwd: "/x", createdAt: "d", cols: 80, rows: 24 },
    ],
  };

  test("activity frames", async () => {
    expect(await rust({ op: "activity", ...roster, id: "a", claude: "c1" })).toEqual(said.take<any>("activity frames"));
  });

  test("roster queries", async () => {
    const attached = ["a", "zz"], busy = ["a", "b", "c", "zz"];
    const cli: Array<[string, number]> = [["a", 9], ["chat", 8], ["zero", 0]];
    // No database yet: Bun's project lookup throws and no row gets a project.
    const theirs = said.take<any>("queries without a database");
    expect(await rust({ op: "queries", ...roster, attached, busy, cli, noDatabase: true })).toEqual(theirs);
    const fleet = said.take<any>("fleet refs with a database");
    expect(await rust({ op: "queries", ...roster, attached, busy, cli })).toEqual({ ...theirs, fleet });
  });

  test("what reaches the bridge", async () => {
    const writes = [["a", "x\x1ay"], ["a", "\x1a"], ["b", "\x1a"], ["a", "l\r\n".repeat(600) + "\r"], ["a", "q".repeat(1100)], ["b", "q".repeat(1100) + "\r"], ["zz", "x"]];
    const fake = async (path: string) => {
      const lines: string[] = [];
      const server = net.createServer((c) => { createInterface({ input: c }).on("line", (l) => lines.push(l)); c.on("error", () => {}); });
      await new Promise<void>((done) => server.listen(path, done));
      return { lines, close: () => server.close() };
    };
    // Windows has no socket files; the named pipe case is not compared here.
    if (process.platform === "win32") return;

    const ours = await fake(join(scratch, "rust.sock"));
    const reply = await rust({ op: "bridge", socket: join(scratch, "rust.sock"), ...roster, writes });

    const bun = said.take<any>("what reaches the bridge");

    expect(reply).toEqual(bun.reply);
    // The Enter of a paste goes later than the reply: waited for. On the Bun side all writes are already out.
    for (let left = 200; ours.lines.length < bun.lines.length && left > 0; left--) await Bun.sleep(25);
    expect([...ours.lines].sort()).toEqual(bun.lines);
    ours.close();
  }, 20_000);
});
