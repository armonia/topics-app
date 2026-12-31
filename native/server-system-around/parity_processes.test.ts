/**
 * Area `processes` of the Rust port against what Bun answered on the same inputs
 * (`parity_processes.cases.json`, long answers by their sha256), errors included. No process of this machine is signalled: the signals
 * of the freezer and of the sweep are recorded by fakes.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml --bin parity_processes
 *   TZ=Europe/Rome bun test ./native/server-system-around/parity_processes.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test as bunTest } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { estimateBasis } from "../../shared/task-countdown";
import { migratedDatabase } from "../chat-schema";
import { recordedCases } from "../recorded";
import { runRust, type Case } from "./driver_processes";

// The dates without a zone read as Bun read them when the answers were recorded.
process.env.TZ = "Europe/Rome";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-processes-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cases = recordedCases(import.meta.path);
let current = "";
const test = (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; return fn() as Promise<void>; }, timeout);
/** What Bun answered at this point of the test (`key` names it where the order is not fixed). */
function said<T = any>(key = current): T {
  return cases.take<T>(key);
}
/** JSON with the keys in order: the two sides may write them in another. */
const stable = (v: any): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object"
  ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v ?? null);

/** An answer as the cases file keeps it: the run's folder hidden, a long one by its hash. */
function kept(answer: unknown): unknown {
  const text = stable(answer).replaceAll(root, "{{root}}");
  return text.length > 600 ? { sha: createHash("sha256").update(text).digest("hex") } : JSON.parse(text);
}

/** Rust's answers, each held to what Bun answered to the same question. */
async function same(asked: Case[]): Promise<any[]> {
  const want = said<unknown[]>();
  const rust = await runRust(asked);
  expect(rust.length).toBe(asked.length);
  expect(want.length).toBe(asked.length);
  asked.forEach((c, i) => expect({ case: c, answer: kept(rust[i]) }).toEqual({ case: c, answer: want[i] }));
  return rust;
}
const all = (op: string, list: unknown[]): Case[] => list.map((args) => ({ op, args }));

/** A repeatable pseudo-random generator. */
function random(seed: number) {
  return (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
}
const pick = <T>(r: (n: number) => number, list: readonly T[]): T => list[r(list.length)]!;
const words = (r: (n: number) => number, alphabet: readonly string[], max: number) =>
  Array.from({ length: r(max) }, () => pick(r, alphabet)).join("");

describe("agent tool children", () => {
  test("times, tables and the alphabet of ps", async () => {
    await same([
      ...all("lstart", ["Sun Oct  4 22:03:12 2026", "Thu Dec 31 23:59:59 2026", "Sun Mar 29 02:30:00 2026", "Sun Feb 31 10:00:00 2026",
        "start-51000", "Xxx Zzz  4 22:03:12 2026", "Mon Jan 1 99:99:99 0099", "  Mon Jan 12 00:00:00 2026  ", ""]),
      ...all("claims", [[null, "x"], [5, null], [5, "junk"], [Date.parse("2026-10-04T22:00:00"), "Sun Oct  4 22:00:29 2026"], [Date.parse("2026-10-04T22:00:00"), "Sun Oct  4 22:00:31 2026"]]),
      ...all("cpu", ["12:34.56", "0:01.58", "1-02:03:04", "abc", "", "1::2", "-1:00", "x-0:01", "1e3"]),
      ...all("table", ["", "  1     0     0   0:01.00 /sbin/init\n 981  1  981  1-00:00:02 bash x.sh\ngarbage\n12 3 4 5 \n\t7 1 7 9 a  b\r"]),
      ...all("encode", ["a b", "a\tb\nc", "c\u0001\u007f", "ò è 漢 😀", "\u00a0\u0081", "x '\\'' y '\"'\"' z", "  many   spaces\u00a0here  "]),
    ]);
  });
  test("roots, guard and groups over random tables", async () => {
    const r = random(7);
    const commands = ["claude --resume=a", "bun test --grep 'brina'", "bun test", "make\n&& make install", "node server.js", "codex", "/usr/bin/yes", "ò run"];
    const encoded = said<Record<string, string>>();
    const asked: Case[] = [];
    for (let n = 0; n < 150; n++) {
      const rows = Array.from({ length: 4 + r(12) }, (_, i) => {
        const pid = 100 + i, command = pick(r, commands);
        const shown = r(2) ? `/bin/zsh -c eval '${encoded[command]!.replace(/'/g, "'\\''")}' < /dev/null` : command;
        return { pid, ppid: pick(r, [1, 100, 101, 102, pid - 1]), pgid: pick(r, [pid, pid, 100, 101, pid - 1]), cpuSeconds: r(100), command: shown };
      });
      const record = () => ({ command: pick(r, commands), startedAt: r(1000) });
      const sessions = Array.from({ length: r(3) }, (_, i) => ({
        sessionKey: `s${i}`, cliPid: pick(r, [100, 101, 102]), topicId: r(2) ? "t" : null, terminalId: null, taskId: r(2) ? "k" : null,
        backgroundBash: Array.from({ length: r(3) }, record), foregroundBash: Array.from({ length: r(2) }, () => pick(r, commands)),
      }));
      const natives = r(2) ? [{ sessionKey: "n", pid: 100 + r(8), command: "  make   all ", topicId: null, terminalId: null, taskId: null }] : [];
      asked.push({ op: "toolRoots", args: { rows, sessions, natives } });
      asked.push({ op: "tree", args: { rows, pid: pick(r, [100, 101, 103, 999]), roles: {
        serverPid: pick(r, [100, 101, 500]), sidecarPids: r(2) ? [101] : [], cliPids: r(2) ? [100, 102] : [], nativeRootPids: r(2) ? [103, 100] : [],
      } } });
    }
    await same(asked);
  });
});

describe("probes", () => {
  test("parsers of lsof and launchctl", async () => {
    const listing = "pid/1 = {\n\tservices = {\n\t\t 2216 - \tcom.apple.WebKit.WebContent.F3\n\t\t 0 - stub\n\t\t 2217 0 com.apple.WebKit.GPU\n\t\t junk\n\t}\n}\n";
    const app = "/opt/ms-playwright/webkit-2272/Playwright.app/Contents/MacOS/Playwright --x";
    await same([
      ...all("lsofStdout", ["p1\nf1\ntREG\nn/tmp/a.output\n", "p1\nf1\ntPIPE\nn/x", "f2\ntREG\nn/x", "", "tREG\nf3\nn/x\nf1\ntREG\nn/y"]),
      ...all("frozenNote", [0, 499, 500, 10_400, 600_000]),
      ...all("peers", [{ text: "p10\nn127.0.0.1:80->127.0.0.1:5000\np11\nn127.0.0.1:5000->127.0.0.1:80\npx\nnskip\np12\nn1.1.1.1:2->3.3.3.3:4", tree: [10] }, { text: "", tree: [] }]),
      ...all("launchctl", [listing, "", "\n\tservices = {\n\t}\n"]),
      ...all("app", [app, "/bin/zsh", "Playwright.app/Contents/MacOS/x", "/x.app/Contents/MacOS/", ""]),
      { op: "xpc", args: { listing, commands: { 2216: "/opt/ms-playwright/webkit-2272/WebContent", 2217: "/System/Library/GPU" },
        calls: [{ app, now: 0 }, { app, now: 30_000 }, { app, now: 61_000 }, { app: "/bin/zsh", now: 0 }] } },
    ]);
  });
  test("captures with a deadline, its own children only", async () => {
    await same(all("capture", [
      { argv: ["/bin/sh", "-c", "printf 'out %s' \"$CAPTURE_PROBE\""], ms: 4000 },
      { argv: ["/bin/sh", "-c", "exit 3"], ms: 4000 },
      { argv: ["/bin/sh", "-c", "trap '' TERM; exec sleep 5"], ms: 150 },
      { argv: ["/bin/sh", "-c", "kill -9 $$"], ms: 4000 },
      { argv: ["/nonexistent/tool"], ms: 100 },
    ]));
  });
  test("the pinned Bun", async () => {
    const repo = (name: string, version?: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      if (version !== undefined) writeFileSync(join(dir, ".bun-version"), version);
      return dir;
    };
    const pins = join(root, "pins");
    mkdirSync(join(pins, "1.2.3"), { recursive: true });
    writeFileSync(join(pins, "1.2.3", "bun"), "");
    await same(all("pinnedBun", [
      { cwd: repo("none"), base: "/bin", root: pins }, { cwd: repo("empty", " \n"), base: "/bin", root: pins },
      { cwd: repo("slash", "../x"), base: "/bin", root: pins }, { cwd: repo("missing", "9.9.9\n"), base: "/bin", root: pins },
      { cwd: repo("ok", "1.2.3\n"), base: "/bin:/usr/bin", root: pins }, { cwd: repo("nobase", "1.2.3"), base: "", root: pins },
    ]));
  });
});

describe("terminal bridge", () => {
  test("create acks, watchdog and the binary chosen", async () => {
    const wait = (id: string, ms = 5000) => ({ do: "wait", id, ms });
    const old = join(root, "old.rs"), young = join(root, "young.rs");
    writeFileSync(old, ""); writeFileSync(young, "");
    utimesSync(old, 1000, 1000); utimesSync(young, 2000.5, 2000.5);
    const choose = { enabled: true, override: null, checkoutBinary: "/b", binaryMtimeMs: 10, newestSourceMtimeMs: 5, nodePath: "/n.mjs" };
    await same([
      ...all("acks", [
        { steps: [wait("a"), { do: "settle", id: "a", pid: 42 }, { do: "settle", id: "a", pid: 43 }] },
        { steps: [wait("a"), wait("a"), { do: "fail", id: "a", error: "boom" }, { do: "fail", id: "zz", error: "x" }] },
        { steps: [wait("a"), wait("b"), { do: "failAll", error: "bridge says no" }] },
        { steps: [wait("a", 30), wait("b", 30), { do: "cancel", id: "b" }] },
      ]),
      ...all("watchdog", [[100_000, 0, 0, 0], [100_000, 50_000, 0, 0], [100_000, 0, 90_000, 5], [100_000, 0, 0, 90_000], [100_000, 0, 0, 70_000], [60_000, 0, 0, 0]]),
      ...all("ptyChoose", [choose, { ...choose, override: "/o" }, { ...choose, enabled: false }, { ...choose, checkoutBinary: null },
        { ...choose, binaryMtimeMs: null }, { ...choose, newestSourceMtimeMs: 11 }, { ...choose, newestSourceMtimeMs: null }]),
      ...all("mtime", [[old, young], [young, join(root, "absent")], [join(root, "absent")], []]),
    ]);
  });
});

describe("commands", () => {
  test("background line, labels and servers", async () => {
    const row = (id: string, wake: boolean, extra = {}) => ({ processId: id, scriptName: `run ${id}`, command: `cmd ${id}`, startedAt: "2026-10-01T10:00:00.000Z",
      status: "running", pid: 10, cmd: { sessionKey: `s-${id.slice(0, 1)}`, topicId: "t1", wake }, ...extra });
    const rows = [row("a1", true, { startedAt: "2026-10-02T10:00:00.000Z" }), row("a2", false), row("b1", false), row("a3", true, { startedAt: "junk" }), { ...row("c", true), cmd: undefined }, row("d", true, { status: "done" })];
    const listen = { a2: [{ host: "127.0.0.1", port: 8000 }], a3: [{ host: "::1", port: 1 }] };
    const recent = [row("r1", false, { status: "done", completedAt: "2026-10-01T10:00:05.000Z", exitCode: 1 }),
      row("r2", false, { status: "done", completedAt: "2026-10-01T09:00:00.000Z" }),
      row("r3", false, { status: "stopped", completedAt: "2026-10-01T10:00:06.000Z", cmd: { sessionKey: "s", topicId: "t2", wake: false, stopped: true } })];
    const on = { ...listen, r1: listen.a2, r2: listen.a2, r3: listen.a2, b1: listen.a2 };
    const addresses = ["127.0.0.1", "::1", "0.0.0.0", "*", "[::]", "localhost", "[::1]", "10.0.0.2"].flatMap((host) => [{ host, port: 9000 }]);
    await same([
      { op: "commandWork", args: { rows, listen } },
      ...all("label", [["ls -la"], ["  \n  for x in 1 2\n do", "  "], ["cmd", "my `job`\n here"], ["x".repeat(60)], ["y", "z".repeat(100)], ["", 5], ["\n\n", null], ["e".repeat(46) + "😀😀"]]),
      ...all("spawned", [null, "script", "command", "detected", "shell"]),
      ...all("background", [{ topicId: "t", sessionKey: "s" }, { topicId: null, sessionKey: "s" }, { topicId: "", sessionKey: "s" }]),
      ...all("nextDelay", [[2000, true, false], [2000, false, false], [20_000, false, false], [20_000, false, true], [30_000, false, false]]),
      ...all("openFirst", [{ listen: addresses, pages: [] }, { listen: [{ host: "h", port: 9 }, { host: "h", port: 3000 }, { host: "h", port: 5173 }], pages: [] },
        { listen: [{ host: "h", port: 9 }, { host: "h", port: 3000 }, { host: "h", port: 1234 }], pages: [1234, 9] }, { listen: [], pages: [] }]),
      ...all("commandShort", ["a  b\nc", "\n\n x ", "q".repeat(80), ""]),
      { op: "servicesOver", args: { running: rows, recent, listen: on, now: Date.parse("2026-10-01T10:00:10.000Z"), topicId: "t1" } },
      { op: "serviceWatch", args: {
        listeners: [{ 10: [{ host: "127.0.0.1", port: 8000 }, { host: "127.0.0.1", port: 9 }] }, { 10: [{ host: "127.0.0.1", port: 9 }, { host: "127.0.0.1", port: 8000 }] }, null, { 10: [] }, { 10: [] }],
        dead: [], html: [9], passes: [[row("a2", false)], [row("a2", false)], [row("a2", false)], [row("a2", false, { cmd: { sessionKey: "s", wake: false, stopped: true } })], [row("a2", false)]],
      } },
      { op: "serviceWatch", args: { listeners: [{ 10: [{ host: "h", port: 1 }] }, { 10: [] }], dead: [10], html: [], passes: [[row("a2", false)], [row("a2", false)], [row("a1", true)]] } },
    ]);
  });
  test("the close claim", async () => {
    const source = readFileSync(join(import.meta.dir, "../../scripts/close-claim-guard-hook.test.ts"), "utf8");
    const fromTests = [...source.matchAll(/"([^"\n]{12,})"/g)].map((m) => m[1]!);
    const r = random(11);
    const parts = ["puoi chiuderla", "non puoi chiuderla", "Si può chiuder la sessione", "you can close it", "You cannot close", "not you can close this",
      "non ancora verificato", "ancora aperto", "aperto:", "not yet merged", "still waiting", "blocked on CI", "niente in sospeso", "no tests are waiting on us",
      " «ancora da fare» ", "`da fare`", "non chiuderla", "don't close it", "manca ancora", ". ", " e ", "\n", "?", " **ok?** ", "È finito", "perché è bloccato da ieri"];
    await same(all("closeClaim", [...fromTests, "", ...Array.from({ length: 300 }, () => words(r, parts, 7))]));
  });
  test("the stdout a command takes away", async () => {
    // The commands written out in Bun's own test of the redirect.
    const written = said<string[]>();
    expect(written.length).toBeGreaterThan(40);
    const r = random(3);
    const parts = ["make", " ", " ", ">", ">>", "&>", "2>", "1>", ">&", "|", "tee", "-a", " cd ", "a.log", "/tmp/x", "/dev/null", "~", "~/p", "~u/x", "..", "/", "./", ";", "&&", "||", "&",
      "(", ")", "((", "[[", "]]", "$", "${V}", "$(x)", "`y`", '"', "'", "\\", "\n", "<<EOF", "EOF", "<", "#", "*", "?", "cd", "if ", "A=1 ", "😀", "-", "2", "$'z'"];
    const commands = [...written, ...Array.from({ length: 1500 }, () => words(r, parts, 16))];
    await same(commands.map((command) => ({ op: "redirect", args: { command, cwd: "/w/dir", home: "/home/u" } })));
  });
  test("the rows of command_runs", async () => {
    const exit = join(root, "run.exit"), log = join(root, "run.log");
    writeFileSync(exit, "0\n"); writeFileSync(log, "one\ntwo\n");
    utimesSync(exit, 1_790_000_000, 1_790_000_000); utimesSync(log, 1_790_000_000, 1_790_000_000);
    const started = "2026-09-01T00:00:00.000Z";
    const files = said<{ exit: unknown; ended: unknown; log: unknown }>();
    const run = (id: string, blockKey = 0) => ({ do: "insert", run: { id, sessionKey: "s", messageId: "m", blockKey, command: "c", cwd: "/w", startedAt: started, authorDeviceId: null } });
    const registry = (processId: string, extra: object) => ({ do: "registry", now: Date.parse("2026-09-02T00:00:00Z"), row: { processId, stopped: false, output: ["a", "b"], ...extra } });
    const big = ["x".repeat(200_000), "è".repeat(100_000), "z".repeat(10)];
    const steps = [
      run("1"), run("1"), run("2", 1), run("3", 2), run("4", 3), run("5", 4), run("6", 5),
      { do: "alive", id: "1", now: 1_800_000_000_000 }, { do: "alive", id: "1", now: 1_800_000_001_000 }, { do: "lastOutput", id: "1" }, { do: "lastOutput", id: "nope" },
      registry("1", {}), registry("2", { exitCode: 0, completedAt: started, droppedLines: 4, output: big }), registry("3", { exitCode: 2, output: ["è".repeat(200_000)] }),
      registry("4", { stopped: true, exitCode: 0 }), registry("4", { exitCode: 1 }), registry("zzz", { exitCode: 1 }),
      { do: "close", id: "5", end: { status: "done", exitCode: 0, endedAt: started, output: "o", droppedLines: 0 } },
      { do: "close", id: "5", end: { status: "error", exitCode: 1, endedAt: started, output: "p", droppedLines: 1 } },
      { do: "lost", run: { processId: "6", startedAt: started, exitPath: exit, logPath: log }, files },
      { do: "latest", sessionKey: "s", messageId: "m" }, { do: "latest", sessionKey: "s", messageId: "other" },
    ];
    const database = (side: string) => {
      const path = join(root, `runs-${side}.db`);
      migratedDatabase(path).close();
      return path;
    };
    const dump = (path: string) => new Database(path).query("SELECT * FROM command_runs ORDER BY id").all();
    const want = said<any>();
    const path = database("rust");
    const [rust] = await runRust([{ op: "runs", args: { db: path, steps } }]);
    expect({ answer: kept(rust), rows: kept(dump(path)) }).toEqual(want);
  });
});

describe("live work and load", () => {
  test("the rows of the strip and the weight of a child", async () => {
    const r = random(5);
    const now = Date.parse("2026-10-01T12:00:00.000Z");
    const at = () => pick(r, [null, "junk", "2026-10-01T11:59:30.000Z", "2026-10-01T11:00:00.000Z", "2026-10-01T12:00:10.000Z"]);
    const id = () => `c${r(5)}`;
    const base = () => ({ id: id(), name: "n", createdAt: pick(r, ["2026-10-01T10:00:00.000Z", "2026-10-01T09:00:00.000Z"]), preview: "p" });
    const phase = () => pick(r, [null, "waiting-prompt", "working", "waiting-results", "finished"]);
    const asked = Array.from({ length: 200 }, () => ({ op: "liveWork", args: { now, ttl: 60_000, input: {
      cli: Array.from({ length: r(3) }, () => ({ ...base(), phase: phase(), busy: !!r(2), reportedAt: at() })),
      native: Array.from({ length: r(3) }, () => ({ ...base(), phase: phase(), sessionKey: pick(r, [null, "", "k"]), unreportedTurn: !!r(2) })),
      ended: Array.from({ length: r(3) }, () => ({ ...base(), runtime: pick(r, ["cli", "topics"]), sessionKey: pick(r, [null, "k"]), endedAt: at(), reportedAt: at() })),
      commands: Array.from({ length: r(2) }, () => ({ processId: id(), name: "cmd", command: "c", startedAt: pick(r, ["b", "a"]), lastLine: "l", listen: [{ host: "h", port: 1 }], wakes: !!r(2) })),
    } } }));
    const usage = (billableTokens: number, cacheReadTokens: number, costUsd?: number) => ({ billableTokens, cacheReadTokens, ...(costUsd === undefined ? {} : { costUsd }) });
    await same([...asked, ...all("weight", [
      { usage: usage(0, 0), context: null }, { usage: usage(0, 0), context: { used: 1, size: 2, estimated: true } },
      { usage: usage(3, 0, 0.125), context: null }, { usage: usage(0, 4, 0.015), context: null },
    ])]);
  });
  test("the finished children of a runtime", async () => {
    const path = join(root, "subagents.db");
    const db = new Database(path);
    db.exec("CREATE TABLE subagents (created_at TEXT, ended_at TEXT, state TEXT, runtime TEXT)");
    for (let i = 0; i < 70; i++) {
      db.query("INSERT INTO subagents VALUES (?, ?, ?, ?)").run("2026-10-01T10:00:00.000Z", `2026-10-01T10:${String(i % 60).padStart(2, "0")}:07.000Z`, ["retired", "stopped", "running"][i % 3]!, i % 2 ? "topics" : null);
    }
    db.close();
    for (const runtime of ["claude-code", "topics", "none"]) {
      const [durations] = await runRust([{ op: "childEstimate", args: { db: path, runtime } }]);
      const bun = said<any>();
      expect(estimateBasis((durations as number[]).map((agentMs) => ({ agentMs }))) ?? null).toEqual(bun as any);
    }
  });
  test("who is burning the machine", async () => {
    const ps = "  1 0 0.0 /sbin/launchd\n 10 1 50.5 bun run server.ts\n 11 10 2.5 /usr/bin/git status\n 12 1 0.5 /x/claude --a\n 13 12 200.5 yes\n 14 12 200.5 yes\n 15 99 0.25 odd\nbad\n 16 1 3 dir/\n";
    await same([...all("parsePs", [ps, "15 99 1.2.3 odd", ""]), ...all("loadTop", [
      { ps, server: 10, sessions: [["sess", 12]], now: 1_800_000_000_123, load: 484.125 },
      { ps: "1 0 2.5 a\n2 0 3.5 b\n3 0 0.5 c\n4 0 0.5 c", server: 0, sessions: [], now: 0, load: 24.005 },
    ])]);
  });
});

describe("offload guard", () => {
  test("verdicts, scripts and configuration", async () => {
    const config = { offloadCommand: "offload", strainPerCore: 3, localOnlyRepos: ["mac-only"], localReasonCategories: ["service", "platform", "output"], agentLaunchers: ["codex", "claude", "jcode", "delegate"] };
    const scripts: Record<string, string> = { "gate.sh": "set -e\nvitest run\n", "a.sh": "bash b.sh", "b.sh": "bash c.sh\nbash a.sh", "c.sh": "cargo test", "./run.sh": "echo hi", "long.sh": "import torch\n" };
    const r = random(9);
    const parts = ["npm test", "npm run build", "pnpm typecheck", "tsc --noEmit", "tsgo --lsp", "nice -n 10 eslint .", "vite build", "go test ./...", "pytest -q", "playwright test", "cd app && ", "offload -- ",
      "OFFLOAD=local ", 'OFFLOAD_WHY="service: local postgres" ', 'OFFLOAD_WHY="output: one build" ', "OFFLOAD_WHY=platform:macos-only ", 'OFFLOAD_WHY="because" ', "codex exec ", 'echo "npm test" ', "# vitest\n",
      "bash gate.sh", "bash a.sh", "./run.sh", " ; ", " | ", "python3 x.py", "python3.11 - ", "bun x.ts", "timeout 300 ", "timeout -s KILL 3m ", "X=1 ", "src/jest.config ", "my-vitest", " ", "long.sh ", "node -e 1", "bun test", "yarn lint:ci"];
    const commands = [...Array.from({ length: 700 }, () => words(r, parts, 5)), "", "npm test", "bash gate.sh", "python3 x.py"];
    const bodies = Object.values(scripts).map((s) => s.split("\n").slice(0, 200).join("\n"));
    // What the shell would run of each text: asked of Bun once, not ported here.
    const shell = said<string[]>();
    const asked = commands.map((command, i) => {
      const exec: Record<string, string> = { [command]: shell[i]! };
      bodies.forEach((body, at) => { exec[body] = shell[commands.length + at]!; });
      return { op: "offload", args: {
        input: { command, cwd: pick(r, ["/w/app", "/w/mac-only/x", undefined]), timeoutMs: pick(r, [undefined, 1000, 600_000, 120_000]), toolName: pick(r, [undefined, "run_command", "bash"]) },
        config: i % 13 === 0 ? { ...config, offloadCommand: "" } : i % 17 === 0 ? { ...config, strainPerCore: 1.5, localReasonCategories: ["a+b", "service"] } : config,
        load: pick(r, [0.5, 3, 3.05, 4.25, 1.55]), scripts, exec,
      } };
    });
    await same([...asked, ...all("offloadConfig", [null, 3, "x", {}, { offloadCommand: " offload ", strainPerCore: "x", localOnlyRepos: [1] },
      { strainPerCore: -1, localReasonCategories: ["z"], agentLaunchers: [] }, { offloadCommand: 4, strainPerCore: 2.5, localOnlyRepos: ["r"] }])]);
  });
});

describe("leftovers and sub-agents", () => {
  test("which orphans a finished run left", async () => {
    const r = random(13);
    const worktree = join(root, "wt");
    mkdirSync(worktree, { recursive: true });
    const asked = Array.from({ length: 150 }, () => {
      const table: Record<number, unknown> = {}, cwds: Record<number, string> = {};
      for (let pid = 10; pid < 10 + r(10); pid++) {
        table[pid] = { ppid: pick(r, [1, 0, 10, 11, pid - 1, 500]), command: pick(r, ["yes", "node x", "pty-bridge --socket s", "bun"]) };
        cwds[pid] = pick(r, [worktree, `${worktree}/sub`, `${worktree}/..hidden`, `${worktree}-other`, root, ""]);
      }
      return { op: "leftovers", args: { worktree: pick(r, [worktree, worktree, "relative", "", `${root}/gone`]), spare: [pick(r, [12, 0, 99])], own: [500], table: r(10) ? table : {}, cwds } };
    });
    await same(asked);
  });
  test("may a child leave this machine", async () => {
    const r = random(17);
    const requests = Array.from({ length: 150 }, () => ({ runtime: pick(r, [null, "topics", "claude-code"]), isGitRepo: !!r(2), machine: pick(r, [null, "local", "node"]),
      macOnlyResource: pick(r, [null, "macos", "browser", "session", "jarvis", "gh"]), localPlace: pick(r, [null, "cwd is a scratch folder of this machine"]) }));
    const places = Array.from({ length: 100 }, () => ({ cwd: pick(r, ["/a/own/x", "/a/own", "/a/owner", "/data/x", "/tmp/s", "/w"]), prompt: pick(r, ["see 127.0.0.1:3000", "LOCALHOST", "x[::1]", "127.0.0.10", "nothing"]),
      ownCheckout: pick(r, ["/a/own", "/a/own//", "", "/"]), dataDirs: ["/data"], scratchDirs: ["/tmp/"] }));
    const node = (load: number, online = true) => ({ machineId: `m${load}`, name: "n", online, slots: 2, load });
    await same([...all("remoteDecision", requests), ...all("localPlace", places), ...all("remoteRun", [
      { nodes: [], baseUrl: "u", token: "t" }, { nodes: [node(2), node(0, false), node(1)], baseUrl: "http://n", token: "test-token" },
      { nodes: [node(0)], baseUrl: null, token: "t" }, { nodes: [node(0)], baseUrl: "u", token: "" },
    ])]);
  });
});

describe("lifecycle losses", () => {
  test("stuck cards, outbox and idle seats", async () => {
    const path = join(root, "losses.db");
    const db = new Database(path);
    db.exec(`CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
      CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, blocks BLOB, timestamp TEXT, partial INTEGER, seq INTEGER);
      CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, dispatch_state TEXT, node_run_open INTEGER, in_progress_at TEXT, updated_at TEXT, machine_id TEXT, assigned_topic_id TEXT);
      CREATE TABLE pending_deliveries (task_id TEXT, created_at TEXT);
      CREATE TABLE deliveries (key TEXT, state TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE machines (id TEXT, status TEXT, slots INTEGER, last_heartbeat_at TEXT, base_url TEXT);`);
    const now = Date.parse("2026-10-01T12:00:00Z");
    const times = ["2026-10-01 11:00:00", "2026-10-01T11:00:00Z", "2026-10-01T13:00:00+02:00", "2026-10-01 11:59:00", "", null, "junk", "2026-10-01T11:58:30.500Z"];
    const r = random(19);
    for (let i = 0; i < 80; i++) {
      db.query("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?)").run(`k${i}`, pick(r, ["in_progress", "done", "review", "todo"]), pick(r, [0, 0, 1]), pick(r, ["starting", "queued", "working", null]), pick(r, [0, 1]), pick(r, times), pick(r, times), pick(r, ["here", "there"]), pick(r, ["t1", "t2"]));
    }
    db.query("INSERT INTO topics VALUES ('t1','s1',0)").run();
    db.query("INSERT INTO messages VALUES ('x','zzz','assistant','',NULL,'2020-01-01T00:00:00Z',1,1)").run();
    times.forEach((t, i) => {
      db.query("INSERT INTO pending_deliveries VALUES (?,?)").run(`p${i}`, t);
      db.query("INSERT INTO deliveries VALUES (?,?,?,?)").run(`d${i}`, i % 3 ? "unknown" : "pending", t, i % 2 ? times[(i + 1) % times.length]! : null);
      db.query("INSERT INTO machines VALUES (?,?,?,?,?)").run(`m${i}`, i % 4 ? "online" : "offline", i % 3, i % 2 ? "2026-10-01T11:59:30Z" : t, null);
    });
    db.close();
    const breakers = join(root, "breakers.json"), broken = join(root, "broken.json");
    writeFileSync(breakers, JSON.stringify({ hang: { m1: { openUntil: now + 1 }, m5: { openUntil: now }, m7: null }, wake: { m2: { openUntil: now + 9, lastFailureAt: now }, gone: { openUntil: now + 9 } }, odd: 3 }));
    writeFileSync(broken, "{");
    const answers = await same(all("losses", [0, 1, 30, 120].flatMap((staleMin) => [null, "here"].map((local) => ({ db: path, now, staleMin, local, breakers })))
      .concat([{ db: path, now, staleMin: 1, local: "", breakers: broken }, { db: path, now, staleMin: 1, local: null, breakers: join(root, "no") }] as any)));
    expect(answers.some((a) => a.total > 0)).toBe(true);
    await same(all("dbTime", [...times, "2026-10-01T11:00:00-0500", "2026-10-01"]));
  });
  test("uncommitted work of a folder", async () => {
    const dir = join(root, "repo");
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).toString();
    const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
    git("init", "-q");
    put("a", "1"); put("gone", "1"); put(".gitignore", "ignored\n");
    git("add", "."); git("commit", "-qm", "one");
    put("a", "2"); put("new file", "n"); put("staged", "s"); put("ignored", "i"); git("add", "staged"); rmSync(join(dir, "gone"));
    const [first] = await same([{ op: "uncommitted", args: { dir } }]);
    put("a", "3"); git("add", "a"); git("commit", "-qm", "two");
    rmSync(join(dir, "new file")); put("staged", "changed");
    await same([{ op: "uncommitted", args: { dir, snapshot: first.snapshot } }, { op: "uncommitted", args: { dir: join(root, "not-a-repo") } }]);
  });
});

describe("live terminals", () => {
  const pane = (id: string, tty: string, cwd = "/p") => [id, "main", "0", "1", tty, "2.1.0", cwd, "w"].join("\t");
  test("parsers", async () => {
    await same([{ op: "terminalParsers", args: {
      tmux: [pane("%1", "/dev/ttys001"), pane("%2", "", ""), pane("x", "t"), "short\tline", ""].join("\n"),
      tabs: "/dev/ttys004\t my tab \n\nnope\tx\n/dev/ttys005\n",
      ps: " 10 1 s004 12 /usr/bin/login\n 11 10 s004 12 -zsh\n 12 11 s004 12 /x/claude\n 13 1 ?? 0 daemon\n 14 1 s005 -1 node\n 5 1 s005 -1 other\n junk",
      lsof: "p10\nn/a\np11\nfcwd\nn/b\npx\nn/c\n",
    } }]);
  });
  test("list, screen and send over a scripted machine", async () => {
    const topics = [{ id: "topics:s1", source: "topics", title: "T", command: null, cwd: "/t", tty: null, busy: true, sessionId: "s1" }];
    const tabs = "/dev/ttys004\ttab four\n/dev/ttys005\ttab five\n";
    const ps = "10 1 s004 11 login\n11 10 s004 11 claude\n20 1 s005 20 zsh\n";
    const cwds = "p11\nn/home/x\np20\nn/home/y\n";
    const killed = { error: { message: "Command failed: osascript", killed: true, signal: "SIGTERM" } };
    const denied = { error: { message: "Command failed: osascript", stderr: "execution error: Not authorized (-1743)\n", code: 1, killed: false } };
    const list = (now: number, force = false) => ({ do: "list", now, force });
    const none = { error: { message: "no server running on x" } };
    const many = <T>(v: T) => Array.from({ length: 12 }, () => v);
    await same(all("terminals", [
      { topics, answers: { tmux: [pane("%1", "/dev/ttys009", ""), pane("%1", "/dev/ttys009"), none, "", pane("%2", ""), "", pane("%3", "")], osascript: [tabs, killed, tabs, tabs], ps: many(ps), lsof: many(cwds) },
        steps: [list(1000), list(1500), list(4000), list(8000), list(12_000), list(70_000), list(400_000)] },
      // The pane holding the tab of ttys004 is gone while the source is stale.
      { topics, answers: { tmux: many(""), osascript: [tabs, killed], ps: [ps, ps, ps, "20 1 s005 20 zsh\n", "99 1 s004 99 sh\n20 1 s005 20 zsh\n"], lsof: many(cwds) },
        steps: [list(1000), list(4000), list(8000), list(11_000), list(400_000)] },
      { topics: [], socket: "/tmp/test.sock", answers: { tmux: [{ error: { message: "boom" } }], osascript: [denied, { error: { message: "spawn ENOENT", code: "ENOENT" } }, { error: { message: "x" } }] },
        steps: [list(1000), list(2000, true), list(70_000, true), list(140_000, true), list(210_000, true)] },
      { topics, answers: { tmux: ["line\r\nend  \r\n\n", "", "", { error: { message: "gone" } }], osascript: ["__missing__", "contents\r", "ok\n", "missing\n"] },
        steps: [{ do: "screen", id: "tmux:%1" }, { do: "screen", id: "terminal:ttys004" }, { do: "screen", id: "terminal:ttys004" }, { do: "screen", id: "topics:s1" }, { do: "screen", id: "topics:s2" },
          { do: "screen", id: "tmux:-x" }, { do: "screen", id: "terminal:x" }, { do: "screen", id: "nope:1" },
          { do: "send", id: "tmux:%1", text: "-hi" }, { do: "send", id: "tmux:%1", text: "", enter: false }, { do: "send", id: "tmux:%1", text: "z" },
          { do: "send", id: "terminal:ttys004", text: "ls" }, { do: "send", id: "terminal:ttys004", text: "ls" }, { do: "send", id: "terminal:ttys004", text: "ls", enter: false },
          { do: "send", id: "topics:s1", text: "a" }, { do: "send", id: "topics:s9", text: "a", enter: false }, { do: "send", id: "bad", text: "a" }] },
    ]));
  });
});

describe("swap freezer", () => {
  test("victim, thaw and the log line", async () => {
    const r = random(23);
    const root_ = { kind: "native", pid: 1, pgid: 1, sessionKey: "s", command: "c", topicId: null, terminalId: null, taskId: null };
    const candidate = (i: number) => ({ root: { ...root_, pid: i }, treePids: [i], xpcPids: [], footprintGB: pick(r, [0.1, 0.5, 2, 3]), residentGB: 1, cpuCores: pick(r, [0, 0.1, 1]), frozenCount: r(3), startedAt: pick(r, [0, 5, 9]) });
    const n = () => pick(r, [null, 0, 1, 7, 10]);
    await same([
      ...all("pickVictim", Array.from({ length: 200 }, () => ({ candidates: Array.from({ length: r(4) }, (_, i) => candidate(i)), inFlight: pick(r, [null, 0, 1, 2]) }))),
      ...all("thawReason", Array.from({ length: 400 }, () => ({ now: pick(r, [0, 100_000, 120_000, 179_999, 180_000, 600_000]), frozenAt: 0, ownerGone: r(10) === 0, sustained: !!r(2), calmForMs: pick(r, [0, 300_000]),
        heldGB: n(), heldGBAtFreeze: n(), residentGBAtFreeze: pick(r, [0, 2]), pagesReadBackPerS: n(), pagesReadBackAtFreeze: n(), effectAlreadyRead: !!r(2) }))),
      ...all("oneLine", [["a\n  b", 120], ["x".repeat(130), 120], ["abcdefgh😀tail", 10], ["", 5]]),
    ]);
  });

  const T0 = 1_760_000_000_000;
  const lstartText = "Sun Oct  4 22:03:12 2026";
  const SERVER = 1733, CLI = 38515;
  const rows = (cpu: number, extra: { pid: number; ppid: number; pgid: number; command: string }[] = []) => [
    { pid: 1, ppid: 0, pgid: 0, command: "/sbin/launchd" }, { pid: SERVER, ppid: 1, pgid: SERVER, command: "bun run server.ts" },
    { pid: CLI, ppid: 1, pgid: CLI, command: "/x/claude --resume=abc" }, { pid: 39135, ppid: CLI, pgid: CLI, command: "bun mcp.ts" },
    { pid: 500, ppid: CLI, pgid: 500, command: "/bin/zsh -c eval 'bun test e2e' < /dev/null" }, { pid: 504, ppid: 500, pgid: 500, command: "bun test e2e" },
    { pid: 600, ppid: 504, pgid: 600, command: "/b/Playwright.app/Contents/MacOS/Playwright" }, ...extra,
  ].map((row) => ({ ...row, cpuSeconds: row.pid >= 500 ? cpu : 1 }));
  const session = { sessionKey: "sess", cliPid: CLI, topicId: "t", terminalId: null, taskId: "card", backgroundBash: [{ command: "bun test e2e", startedAt: Date.parse("2026-10-04T22:03:20") }], foregroundBash: [] };
  const lstart = Object.fromEntries([1, SERVER, CLI, 39135, 500, 504, 600, 700].map((p) => [p, lstartText]));
  const verdict = (sustained: boolean, pages = 100) => ({ sustained, pagesReadBackPerS: pages, debtGBPerMin: -1.9, swapPct: 0.9 });
  /** The words Bun puts on each verdict the beats use. */
  let words_: Record<string, string[]> = {};
  const tick = (i: number, extra: object = {}, sustained = true, pages = 100) => {
    const swap = verdict(sustained, pages);
    return { do: "tick", now: T0 + i * 10_000, table: rows(i * 5), swap, held: { heldGB: 2 }, brake: { interrupted: false, skipped: "noHeavyRun" },
      words: words_[`${sustained}/${pages}`]!, ...extra };
  };
  const world = { footprint: 2_000_000, sessions: [session], natives: [], roles: { serverPid: SERVER, sidecarPids: [], cliPids: [CLI] }, lstart, peers: [], inFlight: 3, mute: [] };

  test("beats: freeze, thaw, refusals", async () => {
    words_ = said<Record<string, string[]>>();
    const scenarios = [
      [tick(0, world), tick(1), tick(2), tick(3), tick(13), tick(14), tick(30, {}, false), tick(31, {}, false), tick(70, {}, false), tick(71), tick(72)],
      [tick(0, world), tick(1), { do: "release", sessionKey: "other", now: T0 + 15_000 }, { do: "release", sessionKey: "sess", now: T0 + 20_000 }, tick(20), tick(21), { do: "thawAll", now: T0 + 230_000 }, tick(40), tick(41)],
      [tick(0, world), tick(1), tick(2, {}, true, 95), tick(13, {}, true, 95), tick(30), tick(31)],
      [tick(0, world), tick(1), tick(62), tick(75), tick(76)],
      [tick(0, world), tick(1, { peers: [9] }), tick(2), tick(3, { mute: ["peers"] }), tick(4, { mute: ["table"] }), tick(5, { mute: ["lstart"] }), { do: "freezable", mute: [] }, { do: "freezable", peers: [1] }, { do: "freezable", mute: ["lstart"], peers: [] }],
      [tick(0, world), tick(1, { mute: ["stat"] }), tick(2, { mute: ["lstart"] }), tick(3, { sessions: [] , mute: ["lstart"]})],
      [tick(0, world), tick(1, { mute: ["unstoppable"] }), tick(20), tick(21)],
      [tick(0, { ...world, inFlight: 1 }), tick(1), tick(2)],
      [tick(0, { ...world, footprint: 10 }), tick(1), tick(2)],
      [tick(0, { ...world, roles: { serverPid: SERVER, sidecarPids: [504], cliPids: [CLI] } }), tick(1), tick(2)],
      [tick(0, world), tick(1, { brake: { interrupted: true, skipped: null } }), tick(2, { brake: { interrupted: false, skipped: "spacing" } }), tick(3, { brake: { interrupted: false, skipped: "exhausted" } }), tick(4, { table: rows(50).slice(0, 4) })],
      [tick(0, { ...world, sessions: [{ ...session, backgroundBash: [{ command: "bun test e2e", startedAt: 0 }] }] }), tick(1), tick(2, { sessions: [{ ...session, backgroundBash: [], foregroundBash: ["bun test e2e"] }] }),
        tick(3, { sessions: [{ ...session, backgroundBash: [] }] }), tick(4, { sessions: [session], table: rows(20, [{ pid: 700, ppid: 504, pgid: 500, command: "/x/codex" }]) })],
      // A browser's services outside the tree, then a native command in the server's own group.
      [tick(0, { ...world, xpc: [700, 701, 504] }), tick(1), tick(13), tick(62)],
      [tick(0, { ...world, sessions: [], natives: [{ sessionKey: "nat", pid: 800, command: "  make   test ", topicId: null, terminalId: "term", taskId: null }],
        lstart: { ...lstart, 800: lstartText, 801: lstartText } }), ...[0, 1, 2, 62].map((i) => tick(i, { table: rows(i * 5, [
        { pid: 800, ppid: SERVER, pgid: SERVER, command: "bash -c make" }, { pid: 801, ppid: 800, pgid: SERVER, command: "make test" }]) }))],
    ];
    const answers = await same(scenarios.map((steps) => ({ op: "freezer", args: { steps } })));
    const trace = JSON.stringify(answers);
    for (const seen of ["[freeze] froze", "[freeze] thawed", "no effect", "established peer", "foreground Bash", "unrecognised child", "agent CLI"]) expect(trace).toContain(seen);
  });
});
