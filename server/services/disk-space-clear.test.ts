/**
 * The rules that never bend: nothing without a choice, only what comes back,
 * never what is in use, in doubt it stays, every round leaves its line.
 *
 * @covers SYSTEM-DISK-08
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceEntries, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { CLEAR_RULES, clearTarget } from "../lib/disk-space-target";
import { isHeld, isToolBusy, readMachineUse, type MachineUse } from "../lib/disk-space-use";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { createDiskSpaceRouter } from "../routes/disk-space";
import { createDiskSpaceService } from "./disk-space-service";

let root: string;
let cache: string;
let calls: string[][];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "disk-clear-")));
  cache = join(root, "cache");
  mkdirSync(cache);
  calls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const idle: MachineUse = { commands: [{ command: "/sbin/launchd", lately: false }], heldPaths: ["/dev/null"] };
const CLEAN = ["npm", "cache", "clean", "--force"];
const found = (dir: string) => ({ paths: [dir], targets: [{ dir, argv: CLEAN, env: {} }] });
const DAY = 24 * 60 * 60 * 1000;
let clock = 1_000_000_000_000;
const entry = (over: Partial<SpaceEntry> = {}): SpaceEntry => ({
  id: "npm", label: "npm", kind: "tool-cache", effect: "redownload", regenerates: true, command: ["npm", "cache", "clean", "--force"],
  locate: async () => found(cache), ...over,
});
function service(entries: SpaceEntry[], over: Partial<Parameters<typeof createDiskSpaceService>[0]> = {}) {
  let weight = 5000;
  return createDiskSpaceService({
    dataDir: join(root, "data"), entries, lowBelowGb: () => 30, volume: () => ({ freeGb: 50, pct: 90 }), now: () => clock,
    measureDir: async () => weight, readUse: async () => idle,
    run: async (argv) => { calls.push(argv); weight = 1000; return { outcome: "ok", stdout: "" }; },
    ...over,
  });
}
type Service = ReturnType<typeof service>;
async function clearAndWait(space: Service, id = "npm") {
  const answer = space.clearNow(id);
  while (space.state().measuring) await Bun.sleep(1);
  return { answer, last: space.state().log[0] };
}

describe("nothing goes until someone chooses", () => {
  test("a new installation measures and clears nothing, however long it runs", async () => {
    const space = service([entry()]);
    await space.measureAll();
    clock += 30 * DAY;
    expect(await space.autoNext()).toBe(false);
    expect(space.state().entries[0]).toMatchObject({ auto: false, lastClear: null });
    expect(calls).toEqual([]);
  });

  test("a chosen entry is cleared once a day, also across a restart, and off again it stops", async () => {
    const entries = [entry(), entry({ id: "pip" })];
    const space = service(entries);
    expect(space.setAuto("npm", true)).toBe("saved");
    expect(calls).toEqual([]);
    expect(await space.autoNext()).toBe(true);
    expect(await service(entries).autoNext()).toBe(false);
    clock += DAY;
    const restarted = service(entries);
    expect(await restarted.autoNext()).toBe(true);
    expect(restarted.state().log.map((r) => [r.id, r.by])).toEqual([["npm", "auto"], ["npm", "auto"]]);
    restarted.setAuto("npm", false);
    clock += DAY;
    expect(await restarted.autoNext()).toBe(false);
    expect(calls).toHaveLength(2);
  });
});

test("turned on, cleared, turned off: the entry never leaves the list, with zero and its switch", async () => {
  mkdirSync(join(root, "npm", "_cacache", "content-v2"), { recursive: true });
  const run: RunTool = async (argv) => {
    if (argv[0] !== "npm") return { outcome: "missing", stdout: "" };
    // As npm does: the whole folder goes.
    if (argv[2] === "clean") rmSync(join(root, "npm", "_cacache"), { recursive: true });
    return { outcome: "ok", stdout: join(root, "npm") };
  };
  const entries = spaceEntries({ mediaDir: join(root, "media"), tempFolders: () => [] }, run);
  const space = service(entries, { run, measureDir: async () => 5000 });
  const npm = (from = space) => from.state().entries.find((e) => e.id === "npm");
  expect(space.setAuto("npm", true)).toBe("saved");
  expect(await space.autoNext()).toBe(true);
  expect(npm()).toMatchObject({ bytes: 0, auto: true, shownOnly: null, lastClear: { result: "cleared", freedBytes: 5000 } });
  // Nothing left to clear: it says so, and stays.
  expect((await clearAndWait(space)).last).toMatchObject({ result: "not-here", freedBytes: 0 });
  expect(npm(service(entries, { run }))).toMatchObject({ bytes: 0, auto: true });
  expect(space.setAuto("npm", false)).toBe("saved");
  expect(npm()).toMatchObject({ bytes: 0, auto: false });
});

describe("only what comes back", () => {
  test("an entry that does not regenerate, is only shown, or whose folder is not recognized cannot be cleared nor turned on", async () => {
    const entries = [
      entry({ id: "keeps", regenerates: false }), entry({ id: "shown", command: null, shownOnly: "command-removes-more" }),
      entry({ id: "pip", locate: async () => ({ paths: [cache], targets: [] }) }),
    ];
    const space = service(entries);
    await space.measureAll();
    expect(space.state().entries[2]).toMatchObject({ command: null, shownOnly: "not-recognized" });
    for (const e of entries) {
      expect(space.clearNow(e.id)).toBe("shown-only");
      expect(space.setAuto(e.id, true)).toBe("shown-only");
    }
    expect(calls).toEqual([]);
  });

  test("a folder that changes between the measure and the command is left alone", async () => {
    for (const second of [{ paths: [cache], targets: [] }, found(join(root, "other"))]) {
      let looks = 0;
      const space = service([entry({ locate: async () => (looks++ === 0 ? found(cache) : second) })]);
      expect((await clearAndWait(space)).last).toMatchObject({ result: "shown-only", freedBytes: 0 });
    }
    expect(calls).toEqual([]);
  });
});

/** Part A and C of the rule: the folder is that cache alone, or there is no target. */
describe("the one rule", () => {
  const { npm, pip } = CLEAR_RULES;
  const go = CLEAR_RULES["go-build"];
  const make = (...parts: string[]) => { const dir = join(root, ...parts); mkdirSync(dir, { recursive: true }); return dir; };

  test("the command is told the resolved folder, the same that is checked", async () => {
    make("disk", "_cacache", "index-v5", "ab");
    symlinkSync(join(root, "disk"), join(root, "link"));
    const target = await clearTarget(join(root, "link"), npm);
    expect(target?.dir).toBe(join(root, "disk", "_cacache"));
    expect(target?.argv).toContain(`--cache=${join(root, "disk")}`);
    const goDir = make("go", "ab");
    expect((await clearTarget(goDir.slice(0, -3), go))?.env.GOCACHE).toBe(join(root, "go"));
  });

  test("a cache just emptied is still recognized", async () => {
    make("pip", "selfcheck");
    expect(await clearTarget(join(root, "pip"), pip)).not.toBeNull();
  });

  test.each([
    ["a project", ["src", "package.json", ".git"]], ["one name of a person among those of the cache", ["http-v2", "notes"]],
    ["a wheel put there by hand", ["wheels/ours-1.0.whl"]], ["an old selfcheck.json, a name anyone may use", ["selfcheck.json"]],
  ])("%s is not a pip cache", async (_name, names) => {
    for (const name of names) make("p", name);
    expect(await clearTarget(join(root, "p"), pip)).toBeNull();
  });

  test("a link inside, a cache that is itself a link, a folder that is not there", async () => {
    make("far"); make("p"); make("n");
    symlinkSync(join(root, "far"), join(root, "p", "http-v2"));
    symlinkSync(join(root, "far"), join(root, "n", "_cacache"));
    expect(await clearTarget(join(root, "p"), pip)).toBeNull();
    expect(await clearTarget(join(root, "n"), npm)).toBeNull();
    expect(await clearTarget(join(root, "nowhere"), pip)).toBeNull();
  });

  test("a folder other accounts may write in is shared with programs that cannot be read", async () => {
    const dir = make("p", "http-v2");
    expect(await clearTarget(join(root, "p"), pip)).not.toBeNull();
    chmodSync(dir, 0o777);
    expect(await clearTarget(join(root, "p"), pip)).toBeNull();
    chmodSync(dir, 0o755);
    chmodSync(join(root, "p"), 0o777);
    expect(await clearTarget(join(root, "p"), pip)).toBeNull();
  });
});

describe("never what is in use, and in doubt it stays", () => {
  const held = (path: string): MachineUse => ({ ...idle, heldPaths: [path] });
  const running = (command: string): MachineUse => ({ ...idle, commands: [{ command, lately: false }] });
  test.each([
    ["an open file", () => held(join(cache, "x")), "in-use"],
    ["a program started from it", () => running(`node ${cache}/a/cli.js`), "in-use"],
    ["an install under way", () => running("npm install"), "in-use"],
    ["a machine that cannot say", () => null, "use-unknown"],
  ])("%s keeps the cache", async (_name, reading, result) => {
    const space = service([entry()], { readUse: async () => reading() });
    expect((await clearAndWait(space)).last).toMatchObject({ result, freedBytes: 0 });
    expect(calls).toEqual([]);
  });

  test("a tool that does not answer, and an entry with no rule on its tool, are left alone", async () => {
    expect((await clearAndWait(service([entry({ locate: async () => "silent" })]))).last).toMatchObject({ result: "tool-silent" });
    expect((await clearAndWait(service([entry({ id: "new-tool" })]), "new-tool")).last).toMatchObject({ result: "in-use" });
    expect(calls).toEqual([]);
  });

  test("an entry left in use is asked again an hour later, not a day", async () => {
    let use: MachineUse | null = held(join(cache, "x"));
    const space = service([entry()], { readUse: async () => use });
    space.setAuto("npm", true);
    await space.autoNext();
    use = idle;
    expect(await space.autoNext()).toBe(false);
    clock += 60 * 60 * 1000;
    expect(await space.autoNext()).toBe(true);
    expect(space.state().log[0]!.result).toBe("cleared");
  });
});

describe("a choice and a disk that cannot be written", () => {
  test("an unreadable choice means nothing is on", async () => {
    for (const written of ["{ half", '{"auto":"npm"}', '{"auto":[1,null]}', "null"]) {
      mkdirSync(join(root, "data"), { recursive: true });
      writeFileSync(join(root, "data", "disk-space.json"), written);
      const space = service([entry()]);
      expect(space.state().entries[0]!.auto).toBe(false);
      expect(await space.autoNext()).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  test("with a full disk the clearing still runs, and a choice that was not written is refused", async () => {
    writeFileSync(join(root, "full"), "");
    const space = service([entry()], { dataDir: join(root, "full", "data") });
    expect(space.setAuto("npm", true)).toBe("not-saved");
    expect(space.state().entries[0]!.auto).toBe(false);
    expect((await clearAndWait(space)).last).toMatchObject({ result: "cleared", freedBytes: 4000 });
  });
});

describe("every round leaves its line", () => {
  test("what it gave back is measured, and unknown when it could not be", async () => {
    expect((await clearAndWait(service([entry()]))).last).toMatchObject({ id: "npm", by: "person", result: "cleared", freedBytes: 4000 });
    expect((await clearAndWait(service([entry()], { measureDir: async () => null }))).last).toMatchObject({ freedBytes: null });
  });

  test("a command that fails is written as failed", async () => {
    const space = service([entry()], { run: async () => ({ outcome: "failed", stdout: "" }) });
    expect((await clearAndWait(space)).last).toMatchObject({ result: "command-failed", freedBytes: 0 });
  });
});

describe("who is using what", () => {
  test("a neighbour with the same beginning is not the same folder", () => {
    expect(isHeld("/a/cache", { ...idle, heldPaths: ["/a/cache-old/x"] })).toBe(false);
    expect(isHeld("/a/cache", { ...idle, heldPaths: ["/a/cache/x"] })).toBe(true);
  });

  test.each([
    ["npm", "npm ci --no-audit", true], ["npm", "node /x/lib/npm-cli.js install", true], ["npm", "npm audit fix", true],
    ["npm", "npm exec vite --port 5317", false], ["npm", "npm run dev", false], ["npm", "claude --print run npm install when done with it", false],
    ["pip", "/usr/bin/python3 -I -m pip wheel x", true], ["pip", "python3 server.py", false],
    ["go-build", "go build ./...", true], ["go-build", "go run .", false],
  ])("%s, started long ago as «%s»: busy %p", (id, command, busy) => {
    expect(isToolBusy(id, { ...idle, commands: [{ command, lately: false }] })).toBe(busy);
  });

  test("a program started through npx just now may still be installing", () => {
    expect(isToolBusy("npm", { ...idle, commands: [{ command: "npm exec vite", lately: true }] })).toBe(true);
  });

  test("a list cut short, or one that misses a process of ours, is no reading", async () => {
    const real = process.env.PATH;
    const bin = join(root, "bin");
    mkdirSync(bin);
    const lsof = join(bin, "lsof");
    try {
      process.env.PATH = `${bin}:${real}`;
      for (const script of ["printf 'p1\\nn/x\\n'; kill -9 $$", "printf 'p1\\nn/x\\n'", `printf 'p${process.pid}\\nn/hal'`, "exit 1"]) {
        writeFileSync(lsof, `#!/bin/sh\n${script}\n`);
        chmodSync(lsof, 0o755);
        expect(await readMachineUse()).toBeNull();
      }
    } finally { process.env.PATH = real; }
  }, 60_000);

  test("the real reading sees this process, and a file it holds", async () => {
    const path = join(cache, "held");
    writeFileSync(path, "x");
    const child = Bun.spawn(["tail", "-f", path], { stdout: "ignore" });
    try {
      let use: MachineUse | null = null;
      for (let i = 0; i < 20 && !(use && isHeld(cache, use)); i++) { await Bun.sleep(100); use = await readMachineUse(); }
      expect(use && isHeld(cache, use)).toBe(true);
    } finally { child.kill(); await child.exited; }
  }, 60_000);
});

/** A request to the routes as whoever the headers and the key say; `db` is the real type with no topics in it. */
const db = new Database(":memory:");
type As = Omit<NonNullable<Parameters<typeof personRequest>[2]>, "body">;
async function ask(space: Service, method: string, path: string, body?: unknown, as: As = { headers: INTERFACE_MARK }) {
  const route = createDiskSpaceRouter({
    db, json: (answer: unknown, status = 200) => Response.json(answer, { status }), readJSON: async (req: Request) => await req.json(),
  } as Parameters<typeof createDiskSpaceRouter>[0], space);
  const answer = (await route(await personRequest(method, path, { ...as, body }), new URL(`http://topics.test${path}`), path, method))!;
  return { status: answer.status, body: await answer.json() as Record<string, unknown> };
}

test("the routes: choose, free now, and the refusals", async () => {
  clearTestKey();
  setRootAnchorForTests(null);
  const space = service([entry(), entry({ id: "shown", command: null, shownOnly: "own-rule" })]);
  expect((await ask(space, "PUT", "/api/disk-space/entries/npm", { auto: "yes" })).status).toBe(400);
  expect((await ask(space, "PUT", "/api/disk-space/entries/npm", { auto: true })).body).toMatchObject({ entries: [{ id: "npm", auto: true }, { auto: false }] });
  expect((await ask(space, "PUT", "/api/disk-space/entries/shown", { auto: true })).status).toBe(409);
  expect((await ask(space, "POST", "/api/disk-space/entries/nope/clear")).status).toBe(404);
  expect((await ask(space, "POST", "/api/disk-space/entries/npm/clear")).status).toBe(202);
  expect((await ask(space, "POST", "/api/disk-space/entries/npm/clear")).status).toBe(409);
  while (space.state().measuring) await Bun.sleep(1);
  expect(calls).toEqual([["npm", "cache", "clean", "--force"]]);
  expect(existsSync(cache)).toBe(true);
});

const AGENT = { "x-agent-token": "a".repeat(64) };
const gestures = [
  ["turning an entry on", "PUT", "/api/disk-space/entries/npm", { auto: true }, 200],
  ["free now", "POST", "/api/disk-space/entries/npm/clear", undefined, 202],
] as const;

describe.each(gestures)("%s is the person's", (_name, method, path, body, done) => {
  beforeEach(() => { clearTestKey(); setRootAnchorForTests(null); });
  afterEach(() => { clearTestKey(); setRootAnchorForTests(undefined); delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; });

  /** Refused, and nothing happened: no choice saved, no command started. */
  async function refused(as: As) {
    const space = service([entry()]);
    const answer = await ask(space, method, path, body, as);
    while (space.state().measuring) await Bun.sleep(1);
    expect([answer.status, answer.body.code]).toEqual([403, "person_only"]);
    expect(space.state().entries[0]!.auto).toBe(false);
    expect(calls).toEqual([]);
  }
  async function passes(as: As) {
    const space = service([entry()]);
    expect((await ask(space, method, path, body, as)).status).toBe(done);
    while (space.state().measuring) await Bun.sleep(1);
    expect(method === "PUT" ? space.state().entries[0]!.auto : calls.length === 1).toBe(true);
  }

  for (const keyed of [false, true]) {
    test(`an agent with its token, dressed as the interface or not: refused, key registered ${keyed}`, async () => {
      if (keyed) await enrollTestKey();
      await refused({ headers: AGENT });
      await refused({ headers: { ...AGENT, ...INTERFACE_MARK } });
    });
    test(`a request with no credential: refused, key registered ${keyed}`, async () => {
      if (keyed) await enrollTestKey();
      await refused({});
    });
  }

  test("a process imitating the interface: refused once the person has a key", async () => {
    await enrollTestKey();
    await refused({ headers: INTERFACE_MARK });
  });

  test("the person with a key: the signed request passes, a signature for another entry does not", async () => {
    const { privateKey } = await enrollTestKey();
    await refused({ headers: INTERFACE_MARK, key: privateKey, sign: { signedTarget: path.replace("npm", "bun") } });
    await passes({ headers: INTERFACE_MARK, key: privateKey });
  });

  test("with no key on macOS the interface mark is not enough: the key comes first", async () => {
    setRootAnchorForTests(join(root, "nowhere", "person-key.pub"));
    await refused({ headers: INTERFACE_MARK });
  });

  test("with no key elsewhere it follows every other reserved action: the interface passes", async () => {
    await passes({ headers: INTERFACE_MARK });
  });

  test("an installation that demands the signature gets it", async () => {
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    await refused({ headers: INTERFACE_MARK });
  });
});

test("the quiet hours: the person's, in range, and only where the entry has them", async () => {
  clearTestKey();
  setRootAnchorForTests(null);
  try {
    const space = service([entry({ quietHours: 6 }), entry({ id: "pip" })]);
    const set = (id: string, body: unknown, as?: As) => ask(space, "PUT", `/api/disk-space/entries/${id}`, body, as);
    expect((await set("npm", { quietHours: 1 }, { headers: AGENT })).status).toBe(403);
    for (const wrong of [{ quietHours: 0 }, { quietHours: 1.5 }, { quietHours: "6" }, { quietHours: 721 }, { quietHours: 2, auto: true }]) expect((await set("npm", wrong)).status).toBe(400);
    expect((await set("pip", { quietHours: 2 })).status).toBe(409);
    expect(space.state().entries.map((e) => e.quietHours)).toEqual([6, null]);
    expect((await set("npm", { quietHours: 2 })).body).toMatchObject({ entries: [{ quietHours: 2, auto: false }, {}] });
    expect(service([entry({ quietHours: 6 })]).state().entries[0]!.quietHours).toBe(2);
  } finally { setRootAnchorForTests(undefined); }
});

test("the safe direction stays open to anyone: turning off, reading, measuring", async () => {
  setRootAnchorForTests(null);
  await enrollTestKey();
  try {
    const space = service([entry()]);
    space.setAuto("npm", true);
    expect((await ask(space, "PUT", "/api/disk-space/entries/npm", { auto: false }, { headers: AGENT })).body).toMatchObject({ entries: [{ auto: false }] });
    expect((await ask(space, "GET", "/api/disk-space", undefined, {})).status).toBe(200);
    expect((await ask(space, "POST", "/api/disk-space/measure", undefined, {})).status).toBe(202);
    while (space.state().measuring) await Bun.sleep(1);
    expect(calls).toEqual([]);
  } finally { clearTestKey(); setRootAnchorForTests(undefined); }
});
