/**
 * The rules that never bend: nothing without a choice, only what comes back,
 * never what is in use, in doubt it stays, every round leaves its line.
 *
 * @covers SYSTEM-DISK-08
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceEntries, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { isFilling, isHeld, readMachineUse, type MachineUse } from "../lib/disk-space-use";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { createDiskSpaceRouter } from "../routes/disk-space";
import { createDiskSpaceService } from "./disk-space-service";

let root: string;
let cache: string;
let calls: string[][];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disk-clear-"));
  cache = join(root, "cache");
  mkdirSync(cache);
  calls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const idle: MachineUse = { commands: ["/sbin/launchd"], startedLately: [], heldPaths: ["/dev/null"] };
const DAY = 24 * 60 * 60 * 1000;
let clock = 1_000_000_000_000;
const entry = (over: Partial<SpaceEntry> = {}): SpaceEntry => ({
  id: "npm", label: "npm", kind: "tool-cache", effect: "redownload", regenerates: true, command: ["npm", "cache", "clean", "--force"],
  locate: async () => [cache], ...over,
});
function service(entries: SpaceEntry[], over: Partial<Parameters<typeof createDiskSpaceService>[0]> = {}) {
  let weight = 5000;
  return createDiskSpaceService({
    dataDir: join(root, "data"), entries, lowBelowGb: () => 30, volume: () => ({ freeGb: 50, pct: 90 }), now: () => clock,
    measureDir: async () => weight, readUse: async () => idle,
    run: async (argv) => { calls.push(argv); weight = 1000; return { ok: true, stdout: "" }; },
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
    const entries = [entry(), entry({ id: "uv" })];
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

describe("only what comes back", () => {
  test("an entry that does not regenerate, is only shown, or is blocked here cannot be cleared nor turned on", async () => {
    const entries = [
      entry({ id: "keeps", regenerates: false }), entry({ id: "shown", command: null, shownOnly: "command-removes-more" }),
      entry({ id: "bun", blockedHere: () => "projects-link-here" }),
    ];
    const space = service(entries);
    await space.measureAll();
    for (const e of entries) {
      expect(space.clearNow(e.id)).toBe("shown-only");
      expect(space.setAuto(e.id, true)).toBe("shown-only");
    }
    expect(calls).toEqual([]);
  });

  test("a block that appears after the last reading still stops the clearing", async () => {
    let linked = false;
    const space = service([entry({ id: "bun", blockedHere: () => (linked ? "projects-link-here" : null) })]);
    await space.measureAll();
    linked = true;
    expect((await clearAndWait(space, "bun")).last).toMatchObject({ result: "shown-only", freedBytes: 0 });
    expect(calls).toEqual([]);
  });
});

describe("never what is in use, and in doubt it stays", () => {
  const held = (path: string): MachineUse => ({ ...idle, heldPaths: [path] });
  test.each([
    ["an open file", () => held(join(cache, "x")), "in-use"],
    ["a program started from it", () => ({ ...idle, commands: [`node ${cache}/a/cli.js`] }), "in-use"],
    ["an install under way", () => ({ ...idle, commands: ["/usr/bin/npm install"] }), "in-use"],
    ["a machine that cannot say", () => null, "use-unknown"],
  ])("%s keeps the cache", async (_name, reading, result) => {
    const space = service([entry()], { readUse: async () => reading() });
    expect((await clearAndWait(space)).last).toMatchObject({ result, freedBytes: 0 });
    expect(calls).toEqual([]);
  });

  test("npx: the entry a process runs from stays, the others go, and all in use runs no command", async () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const key of ["aaaaaaaa11111111", "bbbbbbbb22222222"]) { mkdirSync(join(cache, key)); utimesSync(join(cache, key), old, old); }
    const run: RunTool = async (argv) => { calls.push(argv); return { ok: true, stdout: "" }; };
    const onDemand = { ...spaceEntries({ mediaDir: root, tempFolders: () => [] }, run).find((e) => e.id === "npx")!, locate: async () => [cache] };
    const live = join(cache, "aaaaaaaa11111111", "node_modules", "x");
    const space = service([onDemand], { readUse: async () => held(live) });
    expect((await clearAndWait(space, "npx")).last).toMatchObject({ result: "cleared-in-part", keptInUse: 1 });
    expect(calls).toEqual([["npm", "cache", "npx", "rm", "bbbbbbbb22222222"]]);
    calls = [];
    const allHeld = service([onDemand], { readUse: async () => ({ ...idle, heldPaths: [live, join(cache, "bbbbbbbb22222222", "y")] }) });
    expect((await clearAndWait(allHeld, "npx")).last).toMatchObject({ keptInUse: 2 });
    expect(calls).toEqual([]);
  });

  test("npx: an entry written in the last hour may still be installing, so it stays", async () => {
    mkdirSync(join(cache, "cccccccc33333333"));
    const run: RunTool = async (argv) => { calls.push(argv); return { ok: true, stdout: "" }; };
    const onDemand = { ...spaceEntries({ mediaDir: root, tempFolders: () => [] }, run).find((e) => e.id === "npx")!, locate: async () => [cache] };
    expect((await clearAndWait(service([onDemand]), "npx")).last).toMatchObject({ result: "cleared-in-part", keptInUse: 1 });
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

describe("every round leaves its line", () => {
  test("what it gave back is measured, and unknown when it could not be", async () => {
    expect((await clearAndWait(service([entry()]))).last).toMatchObject({ id: "npm", by: "person", result: "cleared", freedBytes: 4000 });
    expect((await clearAndWait(service([entry()], { measureDir: async () => null }))).last).toMatchObject({ freedBytes: null });
  });

  test("a command that fails is written as failed", async () => {
    const space = service([entry()], { run: async () => ({ ok: false, stdout: "" }) });
    expect((await clearAndWait(space)).last).toMatchObject({ result: "command-failed", freedBytes: 0 });
  });
});

describe("who is using what", () => {
  test("a neighbour with the same beginning is not the same folder, and /private is the same one", () => {
    expect(isHeld("/a/cache", { ...idle, heldPaths: ["/a/cache-old/x"] })).toBe(false);
    expect(isHeld("/tmp/c", { ...idle, heldPaths: ["/private/tmp/c/x"] })).toBe(true);
  });

  test("a dev server started by a tool does not count as an install", () => {
    expect(isFilling("bun", { ...idle, commands: ["bun run server.ts"] })).toBe(false);
    expect(isFilling("bun", { ...idle, commands: ["/x/bun install --frozen-lockfile"] })).toBe(true);
    expect(isFilling("pnpm", { ...idle, commands: ["node /x/pnpm.cjs add left-pad"] })).toBe(true);
  });

  test("a program started through npx days ago has finished installing, one started just now may not have", () => {
    const line = "npm exec vite --port 5317";
    expect(isFilling("npm", { ...idle, commands: [line] })).toBe(false);
    expect(isFilling("npm", { ...idle, commands: [line], startedLately: [line] })).toBe(true);
    // A plain install counts whatever its age.
    expect(isFilling("npm", { ...idle, commands: ["npm ci --no-audit"] })).toBe(true);
  });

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
  beforeEach(clearTestKey);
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

  test("the person without a key is not shut out, on macOS too, where a key needs a paired phone", async () => {
    await passes({ headers: INTERFACE_MARK });
    calls = [];
    rmSync(join(root, "data"), { recursive: true, force: true });
    setRootAnchorForTests(join(root, "nowhere", "person-key.pub"));
    await passes({ headers: INTERFACE_MARK });
  });

  test("an installation that demands the signature gets it", async () => {
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    await refused({ headers: INTERFACE_MARK });
  });
});

test("the safe direction stays open to anyone: turning off, reading, measuring", async () => {
  await enrollTestKey();
  try {
    const space = service([entry()]);
    space.setAuto("npm", true);
    expect((await ask(space, "PUT", "/api/disk-space/entries/npm", { auto: false }, { headers: AGENT })).body).toMatchObject({ entries: [{ auto: false }] });
    expect((await ask(space, "GET", "/api/disk-space", undefined, {})).status).toBe(200);
    expect((await ask(space, "POST", "/api/disk-space/measure", undefined, {})).status).toBe(202);
    while (space.state().measuring) await Bun.sleep(1);
    expect(calls).toEqual([]);
  } finally { clearTestKey(); }
});
