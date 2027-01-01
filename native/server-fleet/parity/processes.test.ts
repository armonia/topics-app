/**
 * The Rust `processes` area against the answers recorded from the Bun server
 * (`processes.cases.json`) on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-fleet/Cargo.toml
 *   bun test ./native/server-fleet/parity/processes.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../../recorded";
import { startDriver } from "./processes";

const root = mkdtempSync(join(tmpdir(), "fleet-processes-"));
let driver: ReturnType<typeof startDriver>;
beforeAll(() => { driver = startDriver(); });
afterAll(async () => {
  await driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

const cases = recordedCases(import.meta.path, { root });
/** What the answer is filed under: the question, with the folders and the PATH of this run taken out. */
const question = (fn: string, args: unknown[]) => `${fn} ${Bun.hash(JSON.stringify(args).replaceAll(root, "{{root}}").replaceAll(JSON.stringify(process.env.PATH ?? "").slice(1, -1), "{{PATH}}")).toString(36)}`;

async function same(fn: string, ...args: unknown[]): Promise<any> {
  const bun = cases.take(question(fn, args));
  const rust = await driver.ask(fn, args);
  expect({ fn, args, out: rust }).toEqual({ fn, args, out: bun });
  return bun;
}

/** A small seeded generator, so that a failure repeats. */
function seeded(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

describe("shell text", () => {
  test("the cases of the offload guard", async () => {
    for (const source of [
      'echo "run pytest later"', "echo 'bun test'", "bash -c 'bun test'", 'timeout 5 bash -lc "bun run e2e \\"x\\""', "eval 'pytest -q'",
      "cat > f <<EOF\nbun test\nEOF\nls", "cat <<'EOF'\n$(bun test)\nEOF", "cat <<EOF\n$(bun test) `ls`\nEOF", "bash <<EOF\nbun test\nEOF",
      "cat x | sh <<-END\n\techo hi\n\tEND\nbun test", 'echo "$(bun test)"', "echo `pytest`", "ls # bun test", "a\\\nb", "x <<< 'bun test'",
      "/bin/bash -c 'a'", "python -c 'bun test'", "echo $((1+2))", 'echo "unterminated', "cat <<", "<<''\nx\n\ny", "",
    ]) await same("shellExecText", source);
  });

  test("random mixes of quotes, heredocs and substitutions", async () => {
    const random = seeded(7);
    const pieces = ["bash", " -c ", "eval ", "'", '"', "$(", ")", "`", "<<", "EOF", "-", "\n", "#", "\\", " ", "x", ";", "|", "&", "$((", "é", "😀", "{", "}", "sh"];
    for (let i = 0; i < 600; i++) {
      const source = Array.from({ length: 1 + Math.floor(random() * 30) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      await same("shellExecText", source);
    }
  });
});

describe("small rules", () => {
  test("terminal kill and exit code", async () => {
    await same("killLog", { sessionId: "0123456789abcdef", reason: "park", caller: "sweep" });
    await same("killLog", { sessionId: "ab", reason: "reload", caller: "x", detail: 'a "b"\n' });
    await same("killLog", { sessionId: "ab", reason: "reload", caller: "x", detail: "" });
    for (const [raw, park] of [[129, true], [129, false], ["1", false], [null, false], [0, false]]) await same("recordedExitCode", raw, park);
  });

  test("spawn metrics", async () => {
    const now = 4_000_000_000_000;
    const counts = await same("spawnMetrics", [
      { kind: "gitStatus", cause: "a", at: now - 16 * 60_000 }, { kind: "gitStatus", cause: "a", at: now - 1 },
      { kind: "gitStatus", cause: "a", at: now }, { kind: "lsof", cause: "ports", at: now },
    ], now);
    expect(counts.counts.gitStatus.a).toBe(2);
  });

  test("exit wake texts", async () => {
    const base = { processId: "p1", topicId: "t", label: "bun test", exitCode: 0, durationMs: 1499, lines: [] as string[] };
    for (const f of [
      base, { ...base, exitCode: null, durationMs: 61_000 }, { ...base, exitCode: 1, durationMs: 3_700_000, lines: ["\x1b[31mred\x1b[0m", "\x1b]0;title\x07x", "```", "`````", ""] },
      { ...base, timedOutAfterMinutes: 30, exitCode: 137 }, { ...base, lines: Array.from({ length: 30 }, (_, i) => `line ${i}`) },
      { ...base, lines: ["y".repeat(500), "😀".repeat(300)] },
    ]) {
      await same("processExitText", f);
      await same("processExitLastLine", f.lines);
    }
    await same("processExitLastLine", ["a", "   ", "\x1b[2K"]);
    for (const c of [
      { wake: true, topicId: "t", stopped: false, watchedBySession: false }, { wake: false, topicId: "t", stopped: false, watchedBySession: false },
      { wake: true, topicId: null, stopped: false, watchedBySession: false }, { wake: true, topicId: "t", stopped: true, watchedBySession: false },
    ]) await same("wakeOwedAtExit", c);
  });

  test("waiting", async () => {
    for (const raw of [undefined, null, 0, -1, 1, 999, 5000.7, 1e9, "3000", " 2e3 ", "0x10", "abc", "", {}, true]) await same("clampWaitTimeout", raw ?? null);
    const lines = ["Server READY on 3000", "error: boom", "nothing", "ready\nfail"];
    for (const p of ["ready", "^error", "bo+m$", "\\d{4}", "(?=ready)", "(a)\\1", "[", "(", "a{2,1}", "", 3]) await same("compileUntil", p, lines);
    const slice = (o: object) => ({ output: "", offset: 0, done: false, status: "running", ...o });
    await same("awaitProcess", { timeoutMs: 1000, slices: [slice({ output: "a\n", offset: 2 }), slice({ offset: 2, pending: "half" })] });
    await same("awaitProcess", { timeoutMs: 1000, until: "half", slices: [slice({ output: "a\n" }), slice({ pending: "half" })] });
    await same("awaitProcess", { timeoutMs: 1000, slices: [slice({ done: true, status: "exited", exitCode: 0, output: "x" }), slice({ done: true, status: "exited", exitCode: 0, output: "last\n", truncatedLines: 3 })] });
    await same("watches");
  });

  test("census line", async () => {
    await same("formatCensus", { examined: 3, uiStateRows: 2, orphans: ["a", "b"], sparedReasons: { attached: 1, "sub-agent": 2 } });
    await same("formatCensus", { examined: 0, uiStateRows: 0, orphans: [], sparedReasons: {} });
  });
});

const PS = [
  "    1     0     0 10-00:00:00  0.0   1000 /sbin/init",
  "  100     1     0       05:00  0.0   2000 /usr/bin/server-parent",
  "  200   100   501       05:00  0.0   3000 bun server.ts",
  "  300   200   501    02:00:00  0.0 9000000 node child-of-server",
  "  400     1   501  1-00:00:00  0,5   4000 node /tmp/gone/dev.js",
  "  401     1   501    03:00:00  0.0   4000 node second",
  "  402     1   501       01:00  0.0   4000 node young",
  "  403     1   501    03:00:00 42.0   4000 node busy",
  "  500     1   501    03:00:00  0.0 8000000 /usr/local/bin/vite --port 5173",
  "  501     1   501    03:00:00  0.0 7000000 python3 -m http.server",
  "  502     1   501    03:00:00  0.0 9500000 /usr/sbin/sshd",
  "  503     1   999    03:00:00  0.0 9500000 node other-user",
  "  600     1   501    03:00:00  0.0 9900000 bun listening",
  "garbage line",
  "  700     1   501        oops  0.0      1 x",
].join("\n");

describe("reaper", () => {
  const world = {
    ps: PS, ownPid: 200, ownUid: 501, trackedPids: [401, 1, -3], protectedPorts: [13000], listeners: [{ pid: 600, port: 13000 }],
    settings: JSON.stringify({ enabled: true, strikes: 2 }),
    cwdExists: { 400: false, 401: false, 500: true }, establishedTcp: { 500: 0, 501: 0 }, swap: [90, 91, 92], swapSamples: [90, 91],
  };

  test("parsing and settings", async () => {
    await same("parsePsRows", PS);
    for (const s of ["05:00", "1:02:03", "2-01:00:00", "2-01:00", "x", "", "1.5:00", " 00:01 "]) await same("parseElapsed", s);
    for (const raw of [
      null, "", "  ", "nope", "[]", "7", '{"enabled":1}', '{"enabled":true,"dryRun":true,"strikes":2.5,"swapPercent":10,"footprintMb":1e9,"leftoverMaxCpuPercent":-1,"leftoverMinAgeMinutes":31.5}',
      '{"devServerPatterns":["a","(",""," ",3]}', '{"devServerPatterns":[]}', '{"devServerPatterns":"a"}',
    ]) {
      await same("parseSettings", raw);
      if (raw !== null) await same("normalizeSetting", raw);
    }
  });

  test("who may be signalled", async () => {
    const out = await same("plan", world);
    expect(out.targets.map((t: any) => t.pid)).toEqual([400, 500]);
    await same("plan", { ...world, settings: null });
    await same("plan", { ...world, swapSamples: [90, null] });
    await same("plan", { ...world, establishedTcp: { 500: 2 } });
    await same("plan", { ...world, cwdExists: {} });
  });

  test("whole passes: disabled, unreadable, dry run, escalation, a pid already gone", async () => {
    await same("reaperPasses", { ...world, settings: null }, 1);
    await same("reaperPasses", { ...world, ps: null }, 1);
    await same("reaperPasses", { ...world, settings: JSON.stringify({ enabled: true, dryRun: true, strikes: 1 }) }, 1);
    await same("reaperPasses", { ...world, stubborn: [500] }, 3);
    await same("reaperPasses", { ...world, gone: [400] }, 2);
  });

  test("lsof cwd", async () => {
    await same("parseLsofCwd", "p12\nfcwd\nn/a b\np13\nn/c (deleted)\nnx\npzz\nn/d\n");
  });
});

describe("pty bridge", () => {
  test("elapsed and implementation", async () => {
    for (const s of ["00:10", "1:02:03", "3-04:05:06", "3-05:06", "10", "x", " 05:00\n"]) await same("bridgeElapsed", s);
    for (const [e, c] of [["/a/pty-bridge", ""], ["pty-bridge-aarch64", "x"], ["node", "node /a/pty-bridge.mjs /s"], ["node", "node pty-bridge.mjsx"], ["node", "vim"]]) await same("bridgeImplementation", e, c);
  });

  test("who holds the socket", async () => {
    const ps = (pid: number, etime: string, comm: string, command: string) => ({
      [`ps -p ${pid} -o etime=`]: ` ${etime}\n`, [`ps -p ${pid} -o comm=`]: `${comm}\n`, [`ps -p ${pid} -o command=`]: `${command}\n`,
    });
    const table = {
      "lsof -t /s.sock": "10\n11\n12\n7\nx\n",
      ...ps(10, "00:30", "curl", "curl --unix-socket /s.sock"),
      ...ps(11, "1-00:00:00", "node", "node pty-bridge.mjs /other.sock"),
      ...ps(12, "01:00", "/x/pty-bridge", "/x/pty-bridge /s.sock"),
    };
    const found = await same("identifyBridge", table, "/s.sock", 7, 1_700_000_000_123);
    expect(found.pid).toBe(12);
    await same("identifyBridge", { ...table, "lsof -t /s.sock": "10\n11\n" }, "/s.sock", 7, 1_700_000_000_123);
    await same("identifyBridge", { ...table, "lsof -t /s.sock": "10\n" }, "/s.sock", 7, 1_700_000_000_123);
    await same("identifyBridge", { "lsof -t /s.sock": "7\n" }, "/s.sock", 7, 0);
    await same("identifyBridge", {}, "/s.sock", 7, 0);
  });
});

describe("liveness and niceness", () => {
  test("zombies", async () => {
    for (const s of ["1 (a) S 0", "2 (x) y) Z 1", "3 (a)", "none", "4 (a) "]) await same("procStatState", s);
    const steps = [{ alive: 1 }, { live: [1, 2, 3, 1] }, { alive: 2 }, { live: [2, 3] }, { alive: 2 }, { live: [2] }, { alive: 4 }];
    await same("liveness", { dead: [4], listings: [{ 1: "S", 2: "Z+" }, null, { 2: "R" }] }, steps);
    await same("liveness", { dead: [], procState: { 1: "Z", 2: "S" } }, steps);
  });

  test("nice table and sweep", async () => {
    const table = " 10 1 0\n 11 10 0\n 12 11 15\n 13 12 -5\n 14 1 0\n bad\n 15 11 x\n";
    await same("parseNiceTable", table);
    await same("niceSweep", table, [10]);
    await same("niceSweep", table, []);
    await same("niceSweep", null, [10]);
  });
});

/** Signal 0 reaches a zombie too: `ps` tells it apart. */
function alive(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
}

describe("killing a tree", () => {
  const w = { descendants: [10, 11, 12], startTimes: [{ 10: "a", 11: "b", 12: "c" }, { 10: "a", 11: "other" }] };
  test("signals, identities and the group", async () => {
    await same("killTree", w, 10, false);
    await same("killTree", w, 10, true);
    await same("killTree", { ...w, startTimes: [{ 10: "a" }, { 10: "recycled" }] }, 10, true);
    await same("killTree", { ...w, startTimes: [{ 10: "a" }, {}] }, 10, true);
    await same("killTree", { descendants: null, startTimes: [{}, {}] }, 10, true);
    await same("killTree", w, 0, true);
  });

  test("a real tree: the same descendants and identities, and nothing left", async () => {
    const root = Bun.spawn(["sh", "-c", "sleep 60 & sleep 60 & wait"], { stdout: "ignore", stderr: "ignore", detached: true });
    await Bun.sleep(300);
    // Pids are born at run time: held to what `ps` says of the tree, not to a recording.
    const table = Bun.spawnSync(["ps", "-eo", "pid=,ppid="]).stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
    const children = table.filter(([, parent]) => parent === root.pid).map(([pid]) => pid!).sort((x, y) => x - y);
    const pids = (await driver.ask("descendants", [root.pid])) as number[];
    expect(children.length).toBeGreaterThanOrEqual(2);
    expect(pids).toEqual(expect.arrayContaining(children));
    expect(pids.length).toBe(3);
    const started = (await driver.ask("startTimes", [pids])) as [number, string][];
    expect(started.map(([pid]) => pid)).toEqual(pids);
    const listed = Bun.spawnSync(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")]).stdout.toString().trim().split("\n").map((line) => line.trim().match(/^(\d+)\s+(.+)$/)!);
    expect(started).toEqual(listed.map((m) => [Number(m[1]), m[2]!]).sort((x: any, y: any) => x[0] - y[0]) as [number, string][]);
    expect(await driver.ask("startTimes", [[]])).toEqual([]);
    await driver.ask("killRealTree", [root.pid]);
    await root.exited;
    await Bun.sleep(500);
    // A zombie nobody reaps (a container without a reaping init) is not alive.
    for (const pid of pids) expect(alive(pid)).toBe(false);
  });
});

describe("bounded spawns", () => {
  test("answers, errors and deadlines", async () => {
    for (const [argv, opts] of [
      [["sh", "-c", "printf out; printf err >&2; exit 3"], {}],
      [["sh", "-c", "kill -9 $$"], {}],
      [["sh", "-c", "kill -TERM $$"], {}],
      [["cat"], { stdinData: "hello\n" }],
      [["true"], { stdinData: "x".repeat(200_000) }],
      [["sh", "-c", "echo $A-$HOME"], { env: { A: "1", PATH: process.env.PATH! } }],
      [["pwd"], { cwd: "/usr" }],
      [["sh", "-c", "printf '\\357\\273\\277bom\\377'"], {}],
      [["/no/such/binary"], {}],
      [["no-such-binary-here"], {}],
      [["true"], { cwd: "/no/such/dir" }],
      [["/etc/hostname"], {}],
      [["sh", "-c", "printf a; sleep 30"], { timeoutMs: 300, graceMs: 100 }],
      [["sh", "-c", "trap '' TERM; printf b; sleep 30"], { timeoutMs: 300, graceMs: 100 }],
      [["sh", "-c", "sleep 30 & printf c"], { timeoutMs: 300, graceMs: 100 }],
      [["sh", "-c", "trap 'printf bye; exit 0' TERM; sleep 30 & wait"], { timeoutMs: 300, graceMs: 500 }],
    ] as [string[], Record<string, unknown>][]) await same("runBounded", argv, opts);
  }, 30_000);

  test("probe of a binary", async () => {
    const script = (name: string, body: string) => {
      const path = join(root, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    for (const path of [
      script("plain", "printf 'tool v1.2.3-rc.1 (x)\\nmore'"), script("colour", "printf '\\033[32mversion 2.0\\033[0m\\n'"),
      script("stderr", "echo 'only words' >&2; exit 1"), script("silent", "exit 0"), script("slow", "exec sleep 30"), join(root, "missing"),
    ]) await same("probe", path);
  }, 30_000);
});
