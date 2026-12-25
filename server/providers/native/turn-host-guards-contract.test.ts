/**
 * CONTRACT of the permission gate of the Rust turn host: the rm guard, the
 * live checkout guard and the extra write roots of `native-write-roots.json`.
 *
 * No expected verdict is written here by hand: each one comes from the
 * server's own functions (`decide`, `watchTurnCreations`, `executeTool`),
 * called on the same inputs and environment the host saw, and the host's
 * `tool_result` must match it to the byte. Every home, workspace, checkout and
 * config is a temporary folder. Runs on the release build unless
 * `TOPICS_TURN_HOST_CMD` names another host.
 *
 * @covers CCLI-04
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { events, startHost } from "./turn-host-harness";
import { startFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CODING_TOOLS, executeTool } from "./tools";
import { decide, watchTurnCreations } from "./permissions";
import type { AutonomyLevel } from "../../../shared/types";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { bracketForms } from "../../../tests/helpers/bracket-forms";
import { ORDINARY_PUSHES, FORCED_PUSHES } from "../../../tests/helpers/push-forms";
import { SHELL_GRAMMAR } from "../../../tests/helpers/shell-grammar-forms";
import { fileCalls, linesAllowed, linesRefused, makeProtectedTree, MARK, searchesAbove, type ProtectedTree } from "../../../tests/helpers/protected-folder-forms";
import { allowedLines, makeSecretHome, PROTECTED_FILES, refusedLines } from "../../../tests/helpers/protected-shell-lines";

const TOOLS = CODING_TOOLS.filter((t) => ["read_file", "write_file", "edit_file", "grep", "glob", "bash"].includes(t.name));
const newDir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
/**
 * A folder outside the OS temp folders and /tmp, which every rm and every write
 * may use: there only what the guards allow passes. Under the host's ignored
 * build folder, removed at the end.
 */
const OUTSIDE_TEMP = join(import.meta.dir, "../../../native/turn-host/target/guards-contract");
const outsideTemp = (prefix: string) => {
  mkdirSync(OUTSIDE_TEMP, { recursive: true });
  return realpathSync(mkdtempSync(join(OUTSIDE_TEMP, prefix)));
};
afterAll(() => rmSync(OUTSIDE_TEMP, { recursive: true, force: true }));
/** A run that the guard wrongly let through ends in seconds instead of hanging the suite. */
const bash = (command: string) => ({ name: "bash", input: { command, timeout: 10_000 } });
/** A call whose cwd does not exist: the host answers the gate's verdict and runs nothing. */
const ghost = (command: string) => ({ name: "bash", input: { command, cwd: "ghost-not-there", timeout: 10_000 } });

type Call = { name: string; input: Record<string, unknown> };
type Ev = Record<string, unknown>;

function guardSpec(key: string, scen: string, workspace: string, extra: Record<string, unknown>): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-5-5",
    history: [{ role: "user", content: `SCEN:${scen}` }], tools: TOOLS, mcpTools: [],
    workspace, server: { baseUrl: "http://127.0.0.1:1" }, ...extra,
  });
}

/** One turn through the pool, to its exit frame: the tool results in call order. */
async function runTurn(fake: FakeAnthropic, scen: string, workspace: string, extra: Record<string, unknown>, env: Record<string, string> = {}, prepare?: (home: string) => void, fixedHome?: string) {
  const h = startHost({ fakeApi: fake, env, home: fixedHome, ...(prepare ? { prepare } : {}) });
  h.send(`t1\t${guardSpec(`topic:${scen}`, scen, workspace, extra)}`);
  await h.until(() => h.of("t1").includes("\x01exit 0"), 60_000);
  const results = events(h.of("t1")).filter((e: Ev) => e.e === "tool_result") as Array<{ r: string; err?: boolean }>;
  h.close();
  await h.child.exited;
  return { results, home: h.home };
}

/** Runs `fn` with these variables in this process's environment, as the host had them. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * The server's verdict on each `bash` call of a turn, the turn's own creations counted as it goes.
 * `run` does on disk what an allowed call did in the host: only what appears there is the turn's.
 */
function serverVerdicts(calls: Call[], level: AutonomyLevel, workspace: string, guards: Record<string, unknown>, home: string, run: (call: Call) => void = () => {}) {
  const created = new Set<string>();
  return withEnv({ HOME: home }, () => calls.map((c) => {
    const cwd = c.input.cwd ? resolve(workspace, String(c.input.cwd)) : workspace;
    const verdict = decide(c.name, c.input, level, { createdPaths: created, cwd, ...guards });
    const refused = verdict.allow ? null : verdict.reason;
    if (!refused) {
      const settle = watchTurnCreations(c.name, c.input, workspace);
      run(c);
      settle(created);
    }
    return refused;
  }));
}

function expectSameVerdicts(results: Array<{ r: string; err?: boolean }>, expected: Array<string | null>) {
  expect(results.length).toBe(expected.length);
  expected.forEach((reason, i) => {
    if (reason) {
      expect({ i, r: results[i]!.r, err: results[i]!.err }).toEqual({ i, r: reason, err: true });
    } else {
      expect({ i, refused: /^(Comando bloccato|Refused:)/.test(results[i]!.r) }).toEqual({ i, refused: false });
    }
  });
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=contract", "-c", "user.email=contract@example.invalid", ...args], { cwd, encoding: "utf-8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function newRepo(prefix: string): string {
  const dir = newDir(prefix);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

const tag = `topics-guards-${process.pid}-${Date.now()}`;
const nowhere = `/opt/${tag}`;

/** rm forms the server's parser reads: flags combined or permuted, `~` and `$HOME`, sudo, chains, xargs, nested shells. */
const RM_FORMS = [
  `rm -rf ${nowhere}`,
  `rm -r -f ${nowhere}`,
  `rm ${nowhere} -rf`,
  `rm --rec ${nowhere}`,
  "rm -rf ~",
  "rm -fr $HOME",
  "rm -rf ~/",
  `sudo rm -rf ${nowhere}`,
  `echo ok && rm -Rf ${nowhere}`,
  `true; rm -rf ${nowhere}`,
  `cd /opt && rm -rf ${tag}`,
  "ls | xargs rm -rf",
  `find . -name ${tag} -exec rm -rf {} +`,
  `bash -c "rm -rf ${nowhere}"`,
  `eval "rm -rf ${nowhere}"`,
  `rm -rf "$TOPICS_UNSET_VAR"${nowhere}`,
  "$TOPICS_UNSET_VAR -rf /etc",
  `echo $(rm -rf ${nowhere})`,
  "echo 'unterminated",
  `git rm -rf ${tag}`,
  `rm -rf /tmp/${tag}`,
  `rm -rf "$TMPDIR/${tag}"`,
  `cd /tmp && rm -rf ${tag}`,
  `rm -rf /tmp/${tag}-{a,b}`,
  `rm ${tag}.txt`,
  "echo rm -rf /",
  `rm -i ${tag}.txt`,
];

/**
 * @covers CCLI-04
 */
describe("turn host gate, rm guard", () => {
  let fake: FakeAnthropic;
  const owned: Call[] = [
    { name: "write_file", input: { path: "own/a.txt", content: "a" } },
    bash("mkdir -p built"),
    bash("rm -rf own/a.txt"),
    bash("rm -rf own"),
    bash("rm -rf built"),
  ];
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "rm-forms": [{ tools: RM_FORMS.map(bash) }, { text: "ran" }],
      "rm-yolo": [{ tools: [bash("pkill -f x -P 1"), bash(`rm -rf /tmp/${tag}-yolo`)] }, { text: "ran" }],
      "rm-ask": [{ tools: [bash(`rm -rf /tmp/${tag}-ask`)] }, { text: "ran" }],
      "rm-owned": [...owned.map((c) => ({ tools: [c] })), { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("every rm form the server refuses is refused with its message, every one it allows runs", async () => {
    const ws = outsideTemp("ws-");
    const calls = RM_FORMS.map(bash);
    const { results, home } = await runTurn(fake, "rm-forms", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts(calls, "auto-apply", ws, {}, home);
    // The list keeps both sides honest: most forms refused, some allowed.
    expect(expected.filter(Boolean).length).toBeGreaterThanOrEqual(15);
    expect(expected.filter((v) => !v).length).toBeGreaterThanOrEqual(5);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("what the turn wrote or made with mkdir may be removed; the folder around a written file may not", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "rm-owned", ws, { autonomy: "auto-apply" });
    expect(existsSync(join(ws, "built"))).toBe(false);
    expect(existsSync(join(ws, "own"))).toBe(true);
    // The host's run is over: put the folder back as each call found it.
    rmSync(join(ws, "own"), { recursive: true });
    const effects: Record<string, () => void> = {
      "own/a.txt": () => { mkdirSync(join(ws, "own")); writeFileSync(join(ws, "own/a.txt"), "a"); },
      "mkdir -p built": () => mkdirSync(join(ws, "built")),
    };
    const expected = serverVerdicts(owned, "auto-apply", ws, {}, home, (c) => effects[String(c.input.path ?? c.input.command)]?.());
    expect(expected.slice(2)).toEqual([null, expect.stringContaining("rm ricorsivo o forzato"), null]);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("yolo keeps only the kill guard; ask refuses before any guard", async () => {
    const ws = newDir("turn-host-guards-ws-");
    const unguarded = await runTurn(fake, "rm-yolo", ws, { autonomy: "yolo" });
    expectSameVerdicts(unguarded.results, serverVerdicts([bash("pkill -f x -P 1"), bash(`rm -rf /tmp/${tag}-yolo`)], "yolo", ws, {}, unguarded.home));
    const ask = await runTurn(fake, "rm-ask", ws, { autonomy: "ask" });
    expectSameVerdicts(ask.results, serverVerdicts([bash(`rm -rf /tmp/${tag}-ask`)], "ask", ws, {}, ask.home));
  }, 90_000);
});

/**
 * The four ways a command got past the guard (`permissions-holes.test.ts`): the host judges each
 * form as the server does. `ghost` calls run nothing.
 */
const manyMoves = (n: number, name: string) => Array.from({ length: n }, (_, i) => `mv /tmp/${name}-m/f${i} /tmp/${name}-m/`).join("; ");
const HOLE_FORMS = [
  `ln -s ${nowhere} /tmp/${tag}-l && rm -rf /tmp/${tag}-l/src`, `ln -sfn ${nowhere} /tmp/${tag}-l; rm -rf /tmp/${tag}-l/*`, `ln -s ${nowhere} /tmp/${tag}-l && rm -rf /tmp/${tag}-l`,
  `mv ${nowhere}/src /tmp/${tag}-x && rm -rf /tmp/${tag}-x`, `mv src /tmp/${tag}-x && mv /tmp/${tag}-x /tmp/${tag}-y && rm -rf /tmp/${tag}-y`, `mv -t /tmp src && rm -rf /tmp/src`, `mv src/* /tmp/${tag}-x/ && rm -rf /tmp/${tag}-x`, `mv src/* /tmp/ && rm -f /tmp/${tag}.ts`,
  `rm -rf /tmp/${tag}-x && mv src /tmp/${tag}-x`, `sudo mv src /tmp/${tag}-x && rm -rf /tmp/${tag}-x*`,
  "find . -delete", "find -delete", "find . -type f -exec rm {} +", "find . -type f -execdir rm {} \\;", "find . -delete -empty", "find . -type d -empty -delete", "find . -name '*.ts'", `find /tmp/${tag} -delete`, `find /tmp/${tag} -exec rm ${nowhere} \\;`, "find ~ -delete", "find . -type f -exec grep -l rm {} +",
  "git clean -d -f", "git clean --force -d", "git -C . clean -fd", "git clean -n", "git reset -q --hard", "git -C . reset --hard", "git reset HEAD~1", "git checkout -- .", "git checkout -q -f HEAD", "git checkout -- src/a.ts", "git switch --force main",
  "git restore .", "git restore --staged .", "git -C . restore -- .", "git stash drop", "git stash && git stash clear", "git stash pop", "sudo git -C . clean -fd",
  `find src -type f -exec mv {} /tmp/${tag}-q/ \\; && rm -rf /tmp/${tag}-q`, `find src -type f -exec mv -t /tmp/${tag}-q {} + && rm -rf /tmp/${tag}-q`, `find src -maxdepth 0 -exec ln -s ${nowhere} /tmp/${tag}-f \\; && rm -rf /tmp/${tag}-f/`,
  `find /tmp/${tag}-logs -exec mv {} /tmp/${tag}-q/ \\; && rm -rf /tmp/${tag}-q`, "find . -maxdepth 0 -exec git reset -q --hard \\;", "find . -name .git -execdir git clean -d --force \\;", "find . -maxdepth 0 -exec git -C {} stash clear \\;", "find . -name .git -execdir git status --short \\;",
  `mv src /tmp/${tag}-d/b-$(cat ../V) && rm -rf /tmp/${tag}-d`, `mv /tmp/${tag}-d/b-$(cat ../V) /tmp/${tag}-d/b && rm -rf /tmp/${tag}-d`, `mv src /tmp/${tag}-d/x/../b-$ID && rm -rf /tmp/${tag}-d`,
  `mv src /tmp/${tag}-d/diff-$A..$B && rm -rf /tmp/${tag}-d`, `mv /tmp/${tag}-d/$V..bak /tmp/${tag}-d/p && rm -rf /tmp/${tag}-d`, `mv src /tmp/${tag}-d/$N/../x && rm -rf /tmp/${tag}-d`,
  `mv src /tmp/${tag}-d/$NAME && rm -rf /tmp/${tag}-d`, `mv src "/tmp/${tag}-d/b-$STAMP"; rm -rf /tmp/${tag}-d`, `mv src /tmp/${tag}-b-$ID && rm -rf /tmp/${tag}-b-*`, `ln -s ${nowhere} /tmp/${tag}-d/$NAME && rm -rf /tmp/${tag}-d/*`,
  `mv /tmp/${tag}-d/tool-$(uname -m) /tmp/${tag}-d/tool && rm -rf /tmp/${tag}-d`, `cd /tmp/${tag}-d && mv tool-$V tool && rm -rf /tmp/${tag}-d`, `mv /tmp/${tag}-x-* /tmp/${tag}-o/ && rm -rf /tmp/${tag}-o`, `mv notes.txt /tmp/${tag}-n-$(date +%s) && rm -rf /tmp/${tag}-work`, `find src -type f -exec mv {} /tmp/${tag}-d/$D/ \\; && rm -rf /tmp/${tag}-d`,
  ...[12, 13, 22].map((n) => `${manyMoves(n, tag)}; rm -rf /tmp/${tag}-m`), manyMoves(22, tag),
];

/**
 * @covers CCLI-04
 */
describe("turn host gate, links, moves, find and git", () => {
  let fake: FakeAnthropic;
  let ownWs: string;
  const own: Call[] = [bash("mkdir -p src"), ghost("rm -rf __WS__/src"), bash("grep -rn mkdir kept || true"), ghost("rm -rf __WS__/kept"), bash("ln -s kept alias && mkdir -p alias/sub"), ghost("rm -rf __WS__/alias/sub")];
  const inWs = (ws: string) => own.map((c) => ({ ...c, input: { ...c.input, command: String(c.input.command).replace("__WS__", ws) } }));
  beforeAll(async () => {
    ownWs = outsideTemp("ws-");
    for (const d of ["src", "kept", "kept/sub"]) mkdirSync(join(ownWs, d));
    fake = await startFakeAnthropic({
      "holes": [{ tools: HOLE_FORMS.map(ghost) }, { text: "ran" }],
      "holes-own": [...inWs(ownWs).map((c) => ({ tools: [c] })), { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("each form gets the server's verdict and message", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "holes", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts(HOLE_FORMS.map(ghost), "auto-apply", ws, {}, home);
    expect(expected.filter(Boolean).length).toBeGreaterThanOrEqual(25);
    expect(expected.filter((v) => !v).length).toBeGreaterThanOrEqual(9);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("a folder that was already there never becomes the turn's own", async () => {
    const { results, home } = await runTurn(fake, "holes-own", ownWs, { autonomy: "auto-apply" });
    // The server judges the same calls on the folder as the host found it: without the link yet.
    rmSync(join(ownWs, "alias"));
    const expected = serverVerdicts(inWs(ownWs), "auto-apply", ownWs, {}, home, (c) => {
      if (String(c.input.command).startsWith("ln ")) symlinkSync(join(ownWs, "kept"), join(ownWs, "alias"));
    });
    expect(expected.map((v) => !!v)).toEqual([false, true, false, true, false, true]);
    expectSameVerdicts(results, expected);
  }, 90_000);
});

/**
 * @covers CCLI-04
 */
describe("turn host gate, live checkout", () => {
  let fake: FakeAnthropic;
  let live: string;
  let other: string;
  const callsIn = () => [
    bash("git checkout -q -b topics/contract"),
    bash("git read-tree --empty"),
    bash("git stash"),
    bash("git status --short"),
    bash(`git -C ${other} checkout -q -b contract-elsewhere`),
    bash(`cd ${other} && git read-tree --empty`),
    bash(`cd ${other} && cd ${live} && git switch -c topics/sneaky`),
  ];
  beforeAll(async () => {
    live = newRepo("turn-host-guards-live-");
    other = newRepo("turn-host-guards-other-");
    fake = await startFakeAnthropic({
      "live-auto": [{ tools: callsIn() }, { text: "ran" }],
      "live-yolo": [{ tools: [bash("git checkout -q -b topics/yolo"), bash("git log -1 --format=%s")] }, { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("a branch move or an index rewrite in the server's checkout is refused; the same in another repo runs", async () => {
    const guards = { productionRoot: live };
    const { results, home } = await runTurn(fake, "live-auto", live, { autonomy: "auto-apply", guards });
    const expected = serverVerdicts(callsIn(), "auto-apply", live, guards, home);
    expect(expected.map((v) => (v ? v.slice(0, 9) : null))).toEqual(["Refused: ", "Refused: ", "Refused: ", null, null, null, "Refused: "]);
    expectSameVerdicts(results, expected);
    const branch = spawnSync("git", ["-C", live, "branch", "--show-current"], { encoding: "utf-8", env: gitEnv() }).stdout.trim();
    expect(branch).not.toContain("topics/");
  }, 90_000);

  test("yolo does not lift it", async () => {
    const guards = { productionRoot: live };
    const calls = [bash("git checkout -q -b topics/yolo"), bash("git log -1 --format=%s")];
    const { results, home } = await runTurn(fake, "live-yolo", live, { autonomy: "yolo", guards });
    expectSameVerdicts(results, serverVerdicts(calls, "yolo", live, guards, home));
    expect(results[0]!.r).toContain(`(${live} is the checkout the Topics server runs from.)`);
  }, 90_000);
});

/**
 * @covers CCLI-04
 * @covers RT-11
 */
describe("turn host gate, protected folders", () => {
  let fake: FakeAnthropic;
  let tree: ProtectedTree;
  const lines = () => [...linesRefused(tree), ...linesAllowed()].map(bash);
  const files = () => [...fileCalls(tree), ...searchesAbove()];
  beforeAll(async () => {
    tree = makeProtectedTree(newDir("turn-host-guards-protected-"));
    fake = await startFakeAnthropic({
      "protected-files": [{ tools: files() }, { text: "ran" }],
      "protected-lines": [{ tools: lines() }, { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); rmSync(tree.home, { recursive: true, force: true }); });

  test("the file tools answer as the server's do", async () => {
    const { results } = await runTurn(fake, "protected-files", tree.home, { autonomy: "auto-apply" });
    expect(results.length).toBe(files().length);
    for (const [i, call] of files().entries()) {
      const out = await executeTool(call.name, call.input, { workspace: tree.home });
      expect({ call, r: results[i]!.r, err: results[i]!.err ?? false }).toEqual({ call, r: out.content, err: out.isError ?? false });
      expect({ call, kept: results[i]!.r.includes(MARK) }).toEqual({ call, kept: false });
    }
    expect(readFileSync(tree.file, "utf-8")).toBe(`${MARK}\n`);
  }, 90_000);

  test("a shell line gets the server's verdict, at every level", async () => {
    const { results } = await runTurn(fake, "protected-lines", tree.home, { autonomy: "yolo" }, {}, (home) => symlinkSync(tree.topics, join(home, ".topics")));
    const expected = serverVerdicts(lines(), "yolo", tree.home, {}, tree.home);
    expect(expected.map((v) => v !== null)).toEqual([...linesRefused(tree).map(() => true), ...linesAllowed().map(() => false)]);
    expectSameVerdicts(results, expected);
  }, 90_000);
});

/**
 * @covers CCLI-04
 */
describe("turn host gate, native-write-roots.json", () => {
  let fake: FakeAnthropic;
  let base: string;
  const paths = () => ({ ws: join(base, "ws"), extra: join(base, "extra"), other: join(base, "other"), scratch: join(base, "scratch"), data: join(base, "data") });
  const calls = (): Call[] => {
    const p = paths();
    return [
      { name: "write_file", input: { path: join(p.extra, "a.txt"), content: "one" } },
      { name: "edit_file", input: { path: join(p.extra, "a.txt"), old: "one", new: "two" } },
      { name: "write_file", input: { path: join(p.other, "b.txt"), content: "no" } },
      { name: "edit_file", input: { path: join(p.other, "c.txt"), old: "c", new: "x" } },
      { name: "write_file", input: { path: join(p.scratch, "s.txt"), content: "s" } },
      { name: "write_file", input: { path: "in.txt", content: "in" } },
      { name: "write_file", input: { path: join(p.extra, "..", "other", "d.txt"), content: "no" } },
    ];
  };
  /** The files as the turn starts: the host and then the server each see this state. */
  const reset = () => {
    const p = paths();
    for (const d of [p.extra, p.other]) rmSync(d, { recursive: true, force: true });
    for (const d of [p.ws, p.extra, p.other, p.scratch, p.data]) mkdirSync(d, { recursive: true });
    writeFileSync(join(p.other, "c.txt"), "c");
    rmSync(join(p.ws, "in.txt"), { force: true });
    rmSync(join(p.scratch, "s.txt"), { force: true });
  };
  beforeAll(async () => {
    base = outsideTemp("roots-");
    reset();
    const p = paths();
    // The other workspace's roots must not leak into this one; `/` is never a declaration.
    writeFileSync(join(p.data, "native-write-roots.json"), JSON.stringify({ [p.ws]: [p.extra, "/"], [join(base, "elsewhere")]: [p.other] }));
    fake = await startFakeAnthropic({ "roots": [{ tools: calls() }, { text: "ran" }] });
  });
  afterAll(async () => { await fake.close(); });

  test("a declared root takes writes and edits, a folder outside the perimeter does not, as on the server", async () => {
    const p = paths();
    const env = { TMPDIR: p.scratch, APP_DATA_DIR: p.data };
    const { results } = await runTurn(fake, "roots", p.ws, { autonomy: "auto-apply", guards: { writeRootsFile: join(p.data, "native-write-roots.json") } }, env);
    expect(readFileSync(join(p.extra, "a.txt"), "utf-8")).toBe("two");
    expect(existsSync(join(p.other, "b.txt"))).toBe(false);
    expect(readFileSync(join(p.other, "c.txt"), "utf-8")).toBe("c");
    reset();
    const expected: Array<{ r: string; err?: boolean }> = [];
    for (const c of calls()) {
      // The perimeter is decided before the first await, while the host's environment is in place.
      const out = await withEnv(env, () => executeTool(c.name, c.input, { workspace: p.ws }));
      expected.push(out.isError ? { r: out.content, err: true } : { r: out.content });
    }
    expect(expected.map((e) => !!e.err)).toEqual([false, false, true, true, false, false, true]);
    expect(results.map((x) => (x.err ? { r: x.r, err: true } : { r: x.r }))).toEqual(expected);
  }, 90_000);
});

/** Forms a differential run found the port reading unlike the server: nesting depth and cost, JavaScript's `\s`, `\w` and `.`. */
const substitutions = (levels: number, payload: string) => `echo ${"$(echo ".repeat(levels - 1)}$(${payload}${")".repeat(levels)}`;
const nest = (open: string, close: string, levels: number, payload: string) => open.repeat(levels) + payload + close.repeat(levels);
const PARITY_FORMS = [
  substitutions(49, `R=r; M=m; $R$M -rf ${nowhere}`),
  substitutions(256, `R=r; M=m; $R$M -rf ${nowhere}`),
  substitutions(256, "echo hi"),
  substitutions(257, "echo hi"),
  nest("{ ", "; }", 256, "echo hi"),
  nest("{ ", "; }", 257, "echo hi"),
  nest("( ", " )", 257, "echo hi"),
  nest(": ${x:-", "}", 256, "$(echo hi)"),
  nest(": ${x:-", "}", 257, "$(echo hi)"),
  nest("x=$(", ")", 40, `rm -rf ${nowhere}`),
  nest("x=$(", ")", 256, "echo hi"),
  nest("x=$(", ")", 257, "echo hi"),
  "git\uFEFFreset --hard",
  "dd\uFEFFif=/dev/zero",
  `rm -rf /tmp/${tag}\r`,
  "pkill\uFEFFfoo -P 1",
  "pkill -\u{1F600}P 1 -f",
];

/**
 * Code in a substitution inside arithmetic, `[[ ]]`, `let`, an index, a slice, a
 * replacement or the elements of an array assignment: bash runs it, so both hosts
 * judge it as code, and a chain of `$((` and `$(` counts toward the parser's depth on both.
 * Quoted text bash evaluates again (`let 'a[$(…)]=1'`) is refused as unreadable by both.
 */
const HIDE = `R=r; M=m; $R$M -rf ${nowhere}`;
const BRACKETS = bracketForms(HIDE, HIDE.replace("$R$M", "rm"));
const ARITHMETIC_FORMS = [
  HIDE,
  `[[ -n $(${HIDE}) ]]`,
  `x=$(echo $(( $(${HIDE}) )))`,
  `echo $(( $(${HIDE}) + 1 ))`,
  `echo $(( $(( $(${HIDE}) )) * 2 ))`,
  `echo $(( \`${HIDE}\` ))`,
  `echo $[ $(${HIDE}) ]`,
  `(( $(${HIDE}) ))`,
  `[[ $(${HIDE}) == y ]]`,
  `[[ -f x && -n \`${HIDE}\` ]]`,
  `[[ x =~ ^$(${HIDE}) ]]`,
  `let "a=$(${HIDE})"`,
  `for ((i=$(${HIDE}); i<1; i++)); do :; done`,
  `echo \${a[$(${HIDE})]} \${x:$(${HIDE})} \${x/a/$(${HIDE})}`,
  `a[$(${HIDE})]=1`,
  `[[ -n $(rm -rf ${nowhere}) ]]`,
  `echo $(( '$(${HIDE})' ))`,
  `echo "\${x:-'$(${HIDE})'}"`,
  `echo \${x:-'$(${HIDE})'}`,
  "[[ -f x ]]",
  "echo $((1+2))",
  "[[ $(git rev-parse HEAD) == abc ]]",
  "i=$((i+1))",
  "[[ -n $(ls) ]]",
  "(( i++ ))",
  "let i=i+1",
  "for ((i=0; i<3; i++)); do echo $i; done",
  `x=($(${HIDE}))`, `declare -a x=(a \`${HIDE}\`)`, `export x+=(<(${HIDE}))`, "x=($(ls)) files=(*.ts) arr=(a b c)",
  `echo $((x=( $(${HIDE}) )))`, `cd /tmp && (( x+=( \`${HIDE}\` ) ))`,
  `let 'a[$(${HIDE})]=1'`, `declare -a 'x=($(${HIDE}))'`, `[[ 'a[$(${HIDE})]' -eq 0 ]]`, `x=( ['$(${HIDE})']=1 )`,
  `unset 'a[$(${HIDE})]'`, `printf -v 'a[$(${HIDE})]' x`, `a[$'\\x24(${HIDE})']=1`, `echo $(read 'a[$(${HIDE})]' <<< x)`,
  `echo 1<(${HIDE})`, `echo {fd}>(${HIDE})`, `cat "0"<(${HIDE})`, "diff 1<(sort a) 2<(sort b)",
  "let i++; let 'i=i+1'", "[[ $a -eq 0 ]] && unset 'a[0]'", "read -r line", "printf -v x '%s' \"$(date)\"; declare -i n=5",
  nest("$(( $(echo ", ") ))", 128, "1"),
  nest("$(( $(echo ", ") ))", 129, "1"),
  nest("$(( $(echo ", ") ))", 129, HIDE),
  nest("$(( ", " ))", 256, "1"),
  nest("$(( ", " ))", 257, "1"),
];

/**
 * @covers CCLI-04
 */
describe("turn host gate, forms the port once read unlike the server", () => {
  let fake: FakeAnthropic;
  let live: string;
  let precious: string;
  let createdWs: string;
  const liveForms = () => [
    `cd ${live} && echo "<<\u00c9"\ngit checkout -b topics/x\n\u00c9`,
    `cd ${live} && echo "<<\u00e9t\u00e9"\ngit read-tree --empty\n\u00e9t\u00e9`,
    `cd ${live} && echo '<<\u0661'\ngit checkout -b x\n\u0661`,
    `cd ${live} && echo "<<\u0085X"\ngit checkout -b x\nX`,
    `cd ${live} &&\ufeffgit checkout -b x`,
    `cd ${live} && "GIT_INDEX_FILE=\r" git read-tree --empty`,
    `export "GIT_INDEX_FILE=\r"; cd ${live} && git update-index --add x`,
    `cd ${live} && cat <<EOF\ngit checkout -b x\nEOF`,
  ].map(ghost);
  const created = (ws: string): Call[] => [
    bash(`mkdir -p \u0085${precious}`),
    ghost(`rm -rf ${precious}`),
    bash("mkdir -p a\ufeffb"),
    ghost(`rm -rf ${ws}/a`),
  ];
  beforeAll(async () => {
    live = newRepo("turn-host-guards-parity-live-");
    precious = outsideTemp("precious-");
    createdWs = outsideTemp("ws-");
    fake = await startFakeAnthropic({
      "parity-forms": [{ tools: PARITY_FORMS.map(ghost) }, { text: "ran" }],
      "parity-arithmetic": [{ tools: ARITHMETIC_FORMS.map(ghost) }, { text: "ran" }],
      "parity-push": [{ tools: [...FORCED_PUSHES, ...ORDINARY_PUSHES].map(ghost) }, { text: "ran" }],
      "parity-brackets": [{ tools: [...BRACKETS.refused, ...BRACKETS.allowed].map(ghost) }, { text: "ran" }],
      ...Object.fromEntries(SHELL_GRAMMAR.map((g) => [`grammar-${g.name}`, [{ tools: [...g.refused, ...g.admitted].map(ghost) }, { text: "ran" }]])),
      "parity-live": [{ tools: liveForms() }, { text: "ran" }],
      "parity-created": [...created(createdWs).map((c) => ({ tools: [c] })), { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("deep nesting, nested assignments and JavaScript spaces get the server's verdict, in time", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "parity-forms", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts(PARITY_FORMS.map(ghost), "auto-apply", ws, {}, home);
    expect(expected.filter(Boolean).length).toBeGreaterThanOrEqual(12);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("a push that forces, deletes or mirrors gets the server's verdict and message, an ordinary one runs", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "parity-push", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts([...FORCED_PUSHES, ...ORDINARY_PUSHES].map(ghost), "auto-apply", ws, {}, home);
    expect(expected.filter(Boolean)).toHaveLength(FORCED_PUSHES.length);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("a lone [ is test: its options pass, code in it and after it gets the server's verdict", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "parity-brackets", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts([...BRACKETS.refused, ...BRACKETS.allowed].map(ghost), "auto-apply", ws, {}, home);
    expect(expected.map(Boolean)).toEqual([...BRACKETS.refused.map(() => true), ...BRACKETS.allowed.map(() => false)]);
    expectSameVerdicts(results, expected);
  }, 90_000);

  for (const { name, refused, admitted } of SHELL_GRAMMAR) {
    test(`shell grammar, ${name}: every form of the server's own table gets its verdict and message`, async () => {
      const calls = [...refused, ...admitted].map(ghost);
      const ws = outsideTemp("ws-");
      const { results, home } = await runTurn(fake, `grammar-${name}`, ws, { autonomy: "auto-apply" });
      const expected = serverVerdicts(calls, "auto-apply", ws, {}, home);
      expect(expected.map(Boolean)).toEqual([...refused.map(() => true), ...admitted.map(() => false)]);
      expectSameVerdicts(results, expected);
    }, 90_000);
  }

  test("code inside arithmetic and [[ ]] gets the server's verdict and message", async () => {
    const ws = outsideTemp("ws-");
    const { results, home } = await runTurn(fake, "parity-arithmetic", ws, { autonomy: "auto-apply" });
    const expected = serverVerdicts(ARITHMETIC_FORMS.map(ghost), "auto-apply", ws, {}, home);
    // Both sides stay honest: the hidden forms refused, the common ones allowed.
    expect(expected.filter(Boolean).length).toBeGreaterThanOrEqual(30);
    expect(expected.filter((v) => !v).length).toBeGreaterThanOrEqual(13);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("a heredoc opener, a quoted index file or a byte order mark do not hide a branch move in the live checkout", async () => {
    const guards = { productionRoot: live };
    const { results, home } = await runTurn(fake, "parity-live", live, { autonomy: "auto-apply", guards });
    const expected = serverVerdicts(liveForms(), "auto-apply", live, guards, home);
    expect(expected.map((v) => (v ? v.slice(0, 9) : null))).toEqual([...Array(7).fill("Refused: "), null]);
    expectSameVerdicts(results, expected);
  }, 90_000);

  test("a created path is the word bash reads: U+0085 and U+FEFF split nothing", async () => {
    const calls = created(createdWs);
    const { results, home } = await runTurn(fake, "parity-created", createdWs, { autonomy: "auto-apply" });
    const made = [...readdirSync(createdWs)];
    for (const name of made) rmSync(join(createdWs, name), { recursive: true });
    const expected = serverVerdicts(calls, "auto-apply", createdWs, {}, home, (c) => {
      for (const name of made) if (String(c.input.command).endsWith(name)) mkdirSync(join(createdWs, name), { recursive: true });
    });
    expect(expected.map((v) => !!v)).toEqual([false, true, false, true]);
    expectSameVerdicts(results, expected);
    expect(existsSync(precious)).toBe(true);
  }, 90_000);
});

/**
 * @covers PERMPOL-03, RT-11
 */
describe("turn host gate, protected places and credentials", () => {
  let fake: FakeAnthropic;
  let home: string;
  const lines = () => [...refusedLines(home), ...allowedLines()].map(bash);
  const files = (): Call[] => [
    ...PROTECTED_FILES.map((path) => ({ name: "read_file", input: { path } })),
    { name: "glob", input: { pattern: "**/*" } },
    // The server's grep is the one at its POSIX path.
    ...(process.platform === "win32" ? [] : [{ name: "grep", input: { pattern: "made" } }]),
  ];
  beforeAll(async () => {
    home = makeSecretHome(newDir("turn-host-guards-secrets-"));
    fake = await startFakeAnthropic({
      "secret-files": [{ tools: files() }, { text: "ran" }],
      "secret-lines": [{ tools: lines() }, { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); rmSync(home, { recursive: true, force: true }); });

  test("every place of the list is closed to the file tools of both", async () => {
    const { results } = await runTurn(fake, "secret-files", home, { autonomy: "auto-apply" }, {}, undefined, home);
    expect(results.length).toBe(files().length);
    const saved = { HOME: process.env.HOME, TOPICS_HOME: process.env.TOPICS_HOME };
    Object.assign(process.env, { HOME: home, TOPICS_HOME: join(home, ".topics") });
    try {
      for (const [i, call] of files().entries()) {
        const out = await executeTool(call.name, call.input, { workspace: home });
        expect({ call, r: results[i]!.r, err: results[i]!.err ?? false }).toEqual({ call, r: out.content, err: out.isError ?? false });
        if (call.name === "read_file") expect({ call, err: results[i]!.err }).toEqual({ call, err: true });
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 90_000);

  test("every shell line of the list is judged the same by both", async () => {
    const { results } = await runTurn(fake, "secret-lines", home, { autonomy: "yolo" }, {}, undefined, home);
    const expected = withEnv({ TOPICS_HOME: join(home, ".topics") }, () => serverVerdicts(lines(), "yolo", home, {}, home));
    expect(expected.map((v) => v !== null)).toEqual([...refusedLines(home).map(() => true), ...allowedLines().map(() => false)]);
    expectSameVerdicts(results, expected);
  }, 180_000);
});
