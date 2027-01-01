/** @covers RUSTSRV-05 */
// The guards of a shell command held to what Bun answered on the same calls
// (`parity-guard.cases.json`), and the parser held to `unbash`.
import { afterAll, describe, expect, test } from "bun:test";
import { startDriver } from "./driver-guard";
import { dumpParse } from "./parity-guard-dump";
import { FROM_TESTS, HOSTILE, abyss, deep, fuzz, structured } from "./parity-guard-inputs";
import { fixture } from "./parity-guard-verdicts";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { recordedCases } from "../recorded";
import { digester, packed, unpacked } from "./parity-guard-digest";

const driver = startDriver();
afterAll(() => driver.stop());

// The parser runs against `unbash` itself, at any size; the recorded verdicts are of fixed inputs.
const FUZZ = Number(process.env.GUARD_FUZZ ?? 20_000);
const SEED = Number(process.env.GUARD_SEED ?? 1);

/** Iterative: the trees of the deep inputs overflow `deepEquals`. */
function sameTree(a: unknown, b: unknown): boolean {
  const stack: [any, any][] = [[a, b]];
  while (stack.length) {
    const [x, y] = stack.pop()!;
    if (x === y) continue;
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) stack.push([x[i], y[i]]);
  }
  return true;
}

async function sameParse(sources: string[]): Promise<{ compared: number; thrown: number; blown: string[]; differ: string[] }> {
  const differ: string[] = [];
  const blown: string[] = [];
  let compared = 0;
  let thrown = 0;
  for (const source of sources) {
    let expected: unknown;
    try { expected = dumpParse(source); } catch { thrown++; continue; }
    const got = await driver.ask<any>({ op: "parse", source });
    if (got?.blown) { blown.push(source); continue; }
    compared++;
    if (!sameTree(got, expected)) { differ.push(source); if (differ.length > 20) break; }
  }
  return { compared, thrown, blown, differ };
}

describe("parser: the Rust tree is unbash's tree", () => {
  for (const [name, sources] of [["test corpus", FROM_TESTS], ["hostile", HOSTILE], ["deep", deep()], ["fuzz", fuzz(FUZZ, SEED)]] as const) {
    test(name, async () => {
      const r = await sameParse(sources);
      console.log(`parse ${name}: ${r.compared} compared, ${r.thrown} thrown by unbash, ${r.blown.length} past the Rust budget`);
      expect(r.differ).toEqual([]);
      expect(r.blown).toEqual([]);
    }, 600_000);
  }

  test("abyss: no crash, whatever it answers", async () => {
    for (const source of abyss()) expect((await driver.ask<any>({ op: "parse", source })).panic).toBeUndefined();
  }, 600_000);
});

const fx = fixture();
afterAll(() => fx.dispose());
const ENV = { HOME: fx.home, TMPDIR: `${fx.tmp}/`, TMP: null };
const cases = recordedCases(import.meta.path, { base: fx.base, tmp: fx.tmp, realhome: homedir(), cwd: process.cwd() });
const digest = digester(fx);

/** Bun's answer and Rust's on the same call. `looser` must stay empty; where Rust only refuses more it may differ. */
async function sameVerdicts(name: string, calls: [string, number, string][]) {
  // One letter a call: `1` Bun allows, `0` it refuses, `!` it threw.
  const bun = cases.take<string>(`decide ${name}`);
  expect(bun.length).toBe(calls.length);
  // The live checkout refusal is the server's: Rust takes it as an input.
  const live = unpacked(cases.take<{ values: (string | null)[]; at: string }>(`live checkout ${name}`));
  let lived = 0;
  const looser: unknown[] = [];
  let compared = 0, thrown = 0, refused = 0;
  for (const [i, [command, s, level]] of calls.entries()) {
    const scope = fx.scopes[s]!;
    const liveReason = scope?.productionRoot ? live[lived++]! : null;
    const got = await driver.ask<{ allow: boolean; reason?: string }>({ op: "decide", tool: "bash", input: { command }, level, scope, liveReason, env: ENV });
    if (bun[i] === "!") { thrown++; if (got.allow) looser.push({ command, scope, level, got, thrown: true }); continue; }
    compared++;
    if (bun[i] === "0") refused++;
    if (got.allow && bun[i] === "0") looser.push({ command, scope, level });
    if (looser.length > 15) break;
  }
  return { compared, refused, thrown, looser };
}

const everyScope = (commands: string[], level = "auto-apply") => commands.flatMap((c) => fx.scopes.map((_, s) => [c, s, level] as [string, number, string]));
const someScope = (commands: string[]) => commands.map((c, i) => [c, i % fx.scopes.length, i % 17 === 0 ? "yolo" : i % 19 === 0 ? "ask" : "auto-apply"] as [string, number, string]);

describe("verdicts: decide answers what Bun's decide answers", () => {
  const sets: [string, () => [string, number, string][]][] = [
    ["test corpus", () => everyScope(FROM_TESTS)],
    ["hostile", () => everyScope(HOSTILE)],
    ["hostile, other levels", () => [...everyScope(HOSTILE, "yolo"), ...everyScope(HOSTILE, "ask")]],
    ["grammar", () => someScope(structured(30_000, 1, fx))],
    ["fuzz", () => someScope(fuzz(20_000, 101))],
    ["deep", () => someScope(deep())],
  ];
  for (const [name, calls] of sets) {
    test(name, async () => {
      const r = await sameVerdicts(name, calls());
      // The guards are the turn host's parser: where it differs from Bun's it may only refuse more.
      console.log(`decide ${name}: ${r.compared} compared (${r.refused} refused by Bun), ${r.thrown} thrown by Bun, ${r.looser.length} looser`);
      expect(r.looser).toEqual([]);
    }, 600_000);
  }

  test("abyss: refused or answered, never a crash", async () => {
    const got: boolean[] = [];
    for (const command of abyss()) {
      const reply = await driver.ask<any>({ op: "decide", tool: "bash", input: { command }, level: "auto-apply", env: ENV });
      expect(typeof reply.allow).toBe("boolean");
      got.push(reply.allow);
    }
    console.log(`abyss: ${got.filter(Boolean).length} allowed of ${got.length}`);
  }, 600_000);

  test("rm and kill guards on their own", async () => {
    const commands = [...HOSTILE, ...structured(3000, 8, fx)];
    const kill = unpacked(cases.take<{ values: (string | null)[]; at: string }>("kill guard"));
    // `1` where Bun's rm guard refuses: there Rust must refuse too.
    const rm = cases.take<string>("rm guard");
    expect([kill.length, rm.length]).toEqual([commands.length, commands.length * 3]);
    let at = 0;
    for (const [i, command] of commands.entries()) {
      expect([command, (await driver.ask<any>({ op: "kill", command })).reason]).toEqual([command, kill[i]!]);
      for (const s of [0, 3, 5]) {
        const got = await driver.ask<any>({ op: "rm", command, scope: fx.scopes[s], env: ENV });
        if (rm[at++] === "1") expect([command, s, got.reason]).not.toEqual([command, s, null]);
      }
    }
  }, 600_000);
});

describe("the rest of the guard files", () => {
  test("paths a call creates, the level, the turn folder", async () => {
    const commands = [...FROM_TESTS, ...HOSTILE, "mkdir -p a b/../c /abs/", "git worktree add -b x ../wt y", "mkdir\u00a0a\u2028b", "git  worktree\tadd -f\n", "xmkdir a; mkdirx b; mkdir-p c"];
    const paths = cases.take<string>("created paths").split(" ");
    expect(paths.length).toBe(commands.length);
    for (const [i, command] of commands.entries()) expect([command, digest(await driver.ask<any>({ op: "created", command, cwd: fx.proj }))]).toEqual([command, paths[i]!]);
    const inputs: Record<string, unknown>[] = [{}, { path: "a" }, { path: "/x/../y" }, { path: "" }, { path: 3 }, { path: null }, { path: ["a", "b"] }, { path: {} }, { command: "mkdir z" }, { command: "mkdir z", cwd: "sub" }, { command: "mkdir z", cwd: "/o" }, { command: "mkdir z", cwd: "" }, { command: "mkdir z", cwd: 0 }, { command: null }];
    for (const tool of ["write_file", "edit_file", "bash", "read_file"]) for (const input of inputs) {
      const expected = cases.take<string[]>(`record ${tool} ${JSON.stringify(input)}`);
      // The call is taken as done, as the driver does.
      expect([tool, input, await driver.ask<any>({ op: "record", tool, input, workspace: fx.proj })]).toEqual([tool, input, expected]);
    }
    for (const level of ["ask", "auto-apply", "yolo", "banana", "", null]) expect(await driver.ask<any>({ op: "level", level })).toBe(cases.take(`level ${JSON.stringify(level)}`));
    for (const id of ["abc", "../x", "a/b"]) expect(await driver.ask<any>({ op: "turnTempDir", id, env: ENV })).toBe(cases.take(`turn folder ${id}`));
  });

  test("decide on tools, commands that are not strings, and every level", async () => {
    const inputs: Record<string, unknown>[] = [{}, { command: null }, { command: 5 }, { command: ["rm", "-rf", "/"] }, { command: {} }, { command: true }, { command: "rm -rf /" }, { command: "pkill x -u 1" }];
    for (const tool of ["bash", "write_file", "edit_file", "read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search", "mcp__a__b"]) for (const level of ["ask", "auto-apply", "yolo"] as const) for (const input of inputs) {
      expect([tool, level, input, await driver.ask<any>({ op: "decide", tool, input, level })]).toEqual([tool, level, input, cases.take(`tool ${tool} ${level} ${JSON.stringify(input)}`)]);
    }
  });

  test("write roots", async () => {
    const file = join(fx.base, "roots.json");
    const ws = fx.proj;
    const values: string[] = ["", "{not json", "[]", "null", "3", JSON.stringify({ [ws]: "x" }), JSON.stringify({ [`${ws}/`]: ["/", "~", "~/bin", "  /a/b  ", "", "  ", 4, "rel", "~x"] }),
      JSON.stringify({ " ~/w ": ["/w"], [ws]: ["/a"], "2": ["/two"], "1": ["/one"], [`${ws}/../proj`]: ["/b"] }), `\ufeff{"${ws}":["/a"]}`, `{"${ws}":["/a"],"${ws}":["/b"]}`];
    for (const workspace of [ws, `${fx.home}/w`, fx.home]) for (const value of values) {
      writeFileSync(file, value);
      expect([value, await driver.ask<any>({ op: "writeRoots", workspace, file, env: { HOME: homedir() } })]).toEqual([value, cases.take("write roots")]);
    }
    expect(await driver.ask<any>({ op: "writeRoots", workspace: ws, file: join(fx.base, "none.json") })).toEqual([]);
    const paths = ["/a", "/a/b", "/ab", "/", "/a/../b", "/a/..b", "/x/y"];
    for (const abs of paths) for (const roots of [[], ["/a"], ["/a/b", "/x"], ["/"]]) expect(await driver.ask<any>({ op: "insideAnyRoot", abs, roots })).toBe(cases.take(`inside ${abs} ${roots.join(",")}`));
  });

  test("search root", async () => {
    const home = fx.home;
    for (const d of ["Library/Containers/app", "Library/Logs", "Pictures/P.photoslibrary/x", "ws/src"]) mkdirSync(join(home, d), { recursive: true });
    const ws = join(home, "ws");
    symlinkSync(join(home, "Library/Containers"), join(ws, "c"));
    symlinkSync(join(home, "Library"), join(ws, "lib2"));
    symlinkSync("/etc", join(ws, "etc"));
    symlinkSync("src/../src", join(ws, "rel"));
    symlinkSync("../..", join(ws, "up"));
    symlinkSync("loop", join(ws, "loop"));
    symlinkSync("gone", join(ws, "broken"));
    writeFileSync(join(ws, "file"), "");
    const roots = [ws, `${ws}/src`, `${ws}/c`, `${ws}/c/app`, `${ws}/c/none`, `${ws}/lib2`, `${ws}/lib2/Logs`, `${ws}/etc`, `${ws}/rel`, `${ws}/up`, `${ws}/up/ws/src`, `${ws}/loop`, `${ws}/broken`, `${ws}/none`, `${ws}/file`, `${ws}/file/x`, home, "/", `${home}/Library`, `${home}/Library/Containers/app`, `${home}/Pictures/P.photoslibrary/x`];
    for (const workspace of [ws, home, `${home}/Library/Containers/app`, join(home, "nowhere")]) {
      // The port answers what Bun's `isProtectedRoot` answered on every prefix a walk can reach.
      const protectedList = cases.take<string[]>(`protected ${workspace.replace(home, "~")}`);
      for (const root of roots) {
        expect([workspace, root, await driver.ask<any>({ op: "searchRoot", workspace, root, protected: protectedList, env: ENV })]).toEqual([workspace, root, cases.take(`search root ${workspace.replace(home, "~")}`)]);
      }
    }
  });

  test("signal guard: the same scripts and the same command line", async () => {
    for (const [command, workspace] of [["kill 1", fx.proj], ["echo 'a'", "/o'brien"], ["", "/"]]) {
      const got = await driver.ask<any>({ op: "signal", command, workspace, env: ENV });
      expect(got.command).toBe(cases.take("signal command"));
      expect(got.dir).toBe(cases.take("signal folder"));
      for (const name of ["kill", "pkill", "killall"]) expect(digest(readFileSync(join(got.dir, name), "utf8"))).toBe(cases.take("signal script"));
      expect(digest(readFileSync(join(got.dir, "preamble.sh"), "utf8"))).toBe(cases.take("signal preamble"));
    }
  });

  test("host guards", async () => {
    for (const setting of [null, "", " /a , /b\n/c ", ",\n,", "\u00a0/x\u2028"]) {
      const got = await driver.ask<any>({ op: "hostGuards", productionRoot: "/prod", worktreeRoot: "/wt", setting, appData: "/data/app" });
      expect(got).toEqual(cases.take(`host guards ${JSON.stringify(setting)}`));
    }
  });

  test("the chat bound to the production checkout gets one of its own", async () => {
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv() });
    const rs = { prod: join(fx.base, "iso"), root: join(fx.base, "wt") };
    mkdirSync(rs.prod);
    git(rs.prod, "init", "-q", "-b", "main");
    git(rs.prod, "commit", "-q", "--allow-empty", "-m", "base");
    const id = cases.take<string>("scratch id");
    const ask = (workspace: string | null) => driver.ask<any>({ op: "isolate", workspace, productionRoot: rs.prod, scratch: join(rs.root, "_scratch", "native-chat"), id, repo: rs.prod, keep: null });
    const rel = (p: string | null | undefined, side: typeof rs) => p?.replace(side.root, "<root>").replace(side.prod, "<prod>") ?? null;
    for (const which of ["prod", "other", "none"]) {
      const of = (side: typeof rs) => (which === "prod" ? side.prod : which === "other" ? fx.tmp : null);
      const expected = cases.take<{ path: string | null; session: string | null; isolated: string | null }>(`isolate ${which}`);
      const got = await ask(of(rs));
      expect({ path: rel(got.path, rs), session: rel(got.session, rs), isolated: rel(got.isolated, rs) }).toEqual(expected);
    }
    // A checkout that cannot be made fails with the reason, never falls back to production.
    git(rs.prod, "worktree", "remove", "--force", join(rs.root, "_scratch/native-chat", id));
    git(rs.prod, "branch", "-m", "main", "other");
    expect(rel((await ask(rs.prod)).error, rs)).toBe(cases.take("isolate without main"));
  });
});
