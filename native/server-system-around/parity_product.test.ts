/**
 * Area `product` of the Rust slice against Bun's own code, on the same inputs,
 * errors included. Every port of the Rust side is answered by the real
 * TypeScript function it stands for.
 *
 *   cargo build --release --manifest-path native/server-system-around/Cargo.toml
 *   bun test ./native/server-system-around/parity_product.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { startDriver, type Ports } from "./driver_product";
import * as brief from "../../server/lib/brief-sections";
import * as warn from "../../server/lib/browser-bridge-warn";
import * as httpLog from "../../server/lib/http-log";
import { readRouteFault } from "../../server/lib/route-fault";
import { readMutedProjects } from "../../server/lib/muted-projects";
import { tabCloseArchives } from "../../server/lib/tab-close-policy";
import { NOT_ARCHIVED_SQL } from "../../server/lib/archived-scope";
import { WS_TRANSPORT_OPTIONS } from "../../server/lib/websocket-options";
import { API_ROUTER_ORDER, buildRouteTable, dispatchRouteTable } from "../../server/route-table";
import { decodePng, encodePng } from "../../server/lib/png-pixels";
import * as canonical from "../../server/lib/canonical-pane-state";
import { computeCascade } from "../../server/services/pane-retirement-cascade";
import { blankPaneFailure, settledUrl } from "../../server/lib/pane-nav-outcome";
import { makeOpenPaneFlow } from "../../server/routes/browser-open-pane-flow";
import { maybeOpenPaneForPageOp } from "../../server/routes/browser-auto-open";
import { makeFocusPaneFlow } from "../../server/routes/browser-bridge-focus";
import { announceLoginRequest, resetDetachedLogins, routeLoginDone } from "../../server/routes/browser-login-request";
import { createHubLive } from "../../server/lib/hub-live";
import * as planService from "../../server/services/plan";
import { createPlanRouter } from "../../server/routes/plan";
import * as displayName from "../../server/services/project-display-name";
import { backfillProjectParents } from "../../server/services/project-family-backfill";
import { knownProjectDirs, isInsideKnownProject, projectPathTokensIn, topicProjectPathsOf } from "../../server/services/known-project-dirs";
import * as view from "../../server/views/view-html";
import { freshDb } from "../../server/routes/tasks-test-support";
import { PLAN_HIERARCHY_DDL } from "../../server/db/test-schema";
import { readWorkflowRules } from "../../server/services/board-workflow";
import { loadFamilyRows } from "../../server/services/project-family-rows";
import { canonicalProjectFor, projectsInsideWorktrees, scanWorkspaceProjects } from "../../server/services/project-path-resolver";
import { isBroadCwd, homeDir } from "../../server/lib/broad-cwd";
import { isMediaRef } from "../../server/browser-local-file-url";
import { escapeHtml } from "../../server/lib/escape-html";
import { projectIdForPath, isAgentWorking } from "../../shared/board";
import { projectPanesKey } from "../../shared/project-keys";
import { familyLinks, formatProjectFamilyLabel, mergedParentMap, projectFamilyLabel, refuseParent } from "../../shared/project-family";
import { unregisteredProjectName } from "../../shared/project-name";
import { sortProjectGroups } from "../../shared/project-order";
import { awaitsHuman } from "../../shared/workflow";
import { isGroupingParent } from "../../shared/grouping-parent";
import { waitOnPerson } from "../../shared/waits-on-person";
import { findDuplicateGroups } from "../../shared/task-similarity";
import { PLAN_SOURCE_KINDS } from "../../shared/plan";
import { HUB_LIVE_TOPICS } from "../../shared/hub-live";
import { isAgentOwnedTopic } from "../../shared/agent-owned";
import { metricLabelsInOrder, rankMetrics } from "../../shared/views";
import { rankColumns } from "../../shared/views-table";
import { groupStepsByDay } from "../../shared/views-timeline";
import { cellText, formatPrice, formatPriceNote } from "../../shared/views-format";
import { VIEWS_IT } from "../../shared/i18n-views-it";
import { VIEWS_EN } from "../../shared/i18n-views-en";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-product-")));
const driver = startDriver();
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-07T12:00:00Z");
const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));
const same = async (op: string, input: unknown, bun: unknown, ports: Ports = {}) => expect(await driver.out(op, input, ports)).toEqual(plain(bun));

describe("small helpers", () => {
  test("brief sections", async () => {
    const raws = [null, 1, "x", {}, { sections: 1 }, { sections: [null, 1, {}, { command: "  " }, { command: "﻿" }, { command: "ls", name: "" }, { command: "a", name: "n", timeoutSec: 5 }, { command: "b", timeoutSec: -1 }, { command: "c", timeoutSec: "9" }, { command: "d", timeoutSec: 1.5 }] }];
    for (const raw of raws) await same("parseSections", { raw }, brief.parseSections(raw));
    const raw = { sections: [{ command: "a" }, { command: "b" }, { command: "c" }, { command: "d" }] };
    const runs = [{ code: 0, stdout: " one \n" }, null, { code: 1, stdout: "no" }, { code: 0, stdout: "  " }];
    let n = 0;
    const bun = await brief.collectSections(brief.parseSections(raw), async () => {
      const r = runs[n++];
      if (!r) throw new Error("x");
      return r;
    });
    await same("collectSections", { raw, runs }, bun);
  });

  test("the bridge's error line", async () => {
    const texts = ["plain", "", "\n\n  second line ", "\x1b[31mred\x1b[0m done", "\x1b]0;title\x07after", "\x1b]52;c;abc", "\x9b1mx", "a​‮b\tc", "​\nreal", "x line", "y".repeat(499) + "\u{1F600}z", "z".repeat(600), "\x1b7\x1b(Bok"];
    const reasons: Array<[object, unknown]> = [];
    for (const t of texts) {
      reasons.push([{ text: t }, t]);
      reasons.push([{ error: true, message: t, name: "Boom" }, Object.assign(new Error(t), { name: "Boom" })]);
    }
    reasons.push([{ error: true, message: "", name: "" }, Object.assign(new Error(""), { name: "" })]);
    reasons.push([{ text: null }, Object.create(null)]);
    const realWarn = console.warn;
    for (const [rust, value] of reasons) {
      let line = "";
      console.warn = (l: string) => { line = l; };
      warn.warnBridgeServerError("tool", "ctx", 500, value);
      console.warn = realWarn;
      const [text, warning] = await driver.out("bridge", { reason: rust, now: NOW });
      expect(text).toBe(warn.bridgeErrorText(value));
      expect(warning.slice(warning.indexOf(" tool "))).toBe(line.slice(line.indexOf(" tool ")));
    }
  });

  test("the HTTP line, the route fault", async () => {
    for (const path of ["/api/browsers/a/viewers", "/api/browsers//viewers", "/api/browsers/a/b/viewers", "/api/system/presence", "/api/claude-hooks", "/api/claude-hooks/x", "/api/claude-hooksx", "/api/topics"]) {
      for (const [status, ms] of [[200, 3], [200, 201], [404, 1], [500, 1.5]]) {
        await same("httpLog", { path, method: "GET", status, ms, now: NOW }, httpLog.httpLogLine(new Date(NOW), "GET", path, status!, ms!));
      }
    }
    for (const ms of ["40", " 40 ", "0", "-1", "x", "", "0x10", "1e3", "Infinity", "12px"]) {
      for (const env of [{ TOPICS_E2E: "1", TOPICS_ROTTE_FAULT_MS: ms }, { TOPICS_ROTTE_FAULT_MS: ms }, { TOPICS_E2E: "1", TOPICS_ROTTE_FAULT_MS: ms, TOPICS_ROTTE_FAULT_PATH: "/x" }]) {
        await same("routeFault", { env }, readRouteFault(env));
      }
    }
  });

  test("muted projects and archive-on-close", async () => {
    const values = [null, "", "nope", "1", "\"s\"", "[]", "{}", '{"mutedProjects":"a"}', '{"mutedProjects":["a","",1,null,"b"],"closeArchives":true}', '{"closeArchives":"true"}', '{"closeArchives":false}'];
    for (const [i, value] of values.entries()) {
      const file = join(root, `settings-${i}.db`);
      const db = new Database(file);
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)");
      if (value !== null) db.query("INSERT INTO ui_state VALUES ('settings', ?)").run(value);
      await same("settings", { db: file }, [readMutedProjects(db), tabCloseArchives(db)]);
      db.close();
    }
    await same("settings", { db: join(root, "empty.db") }, [[], false]);
  });

  test("constants and the route table", async () => {
    await same("constants", {}, { notArchived: NOT_ARCHIVED_SQL, routes: API_ROUTER_ORDER, ws: WS_TRANSPORT_OPTIONS.maxPayloadLength, deflate: WS_TRANSPORT_OPTIONS.perMessageDeflate });
    for (const table of [[null, null], [{ answer: null }, null, { answer: "b" }, { answer: "c" }], []]) {
      const entries = table.map((t) => ({ name: "x" as never, condition: null, router: t ? () => t.answer as never : null }));
      await same("dispatchRoutes", { table }, await dispatchRouteTable(entries, new Request("http://x/"), new URL("http://x/"), "/", "GET"));
    }
    expect(buildRouteTable(Object.fromEntries(API_ROUTER_ORDER.map((n) => [n, () => null])) as never).map((e) => e.name)).toEqual([...API_ROUTER_ORDER]);
  });
});

describe("png", () => {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const chunk = (type: string, body: number[]) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    return [...len, ...Buffer.from(type), ...body, 0, 0, 0, 0];
  };
  const ihdr = (w: number, h: number, depth: number, color: number, interlace = 0) => {
    const b = Buffer.alloc(13);
    b.writeUInt32BE(w, 0);
    b.writeUInt32BE(h, 4);
    b[8] = depth;
    b[9] = color;
    b[12] = interlace;
    return chunk("IHDR", [...b]);
  };

  test("every filter and color type decodes to the same pixels", async () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) >> 16;
    for (const [color, ch] of [[0, 1], [2, 3], [4, 2], [6, 4]]) {
      const rows: number[] = [];
      for (let y = 0; y < 10; y++) rows.push(y % 5, ...Array.from({ length: 7 * ch! }, () => rand() & 0xff));
      for (const cut of [0, 9]) {
        const bytes = [...signature, ...ihdr(7, 10, 8, color!), ...chunk("IDAT", [...deflateSync(Buffer.from(rows.slice(0, rows.length - cut)))]), ...chunk("IEND", [])];
        const bun = decodePng(Buffer.from(bytes));
        await same("decodePng", { bytes }, { width: bun.width, height: bun.height, data: [...bun.data] });
      }
    }
  });

  test("refusals", async () => {
    const bad = [
      [1, 2, 3],
      [...signature],
      [...signature, ...ihdr(1, 1, 16, 6)],
      [...signature, ...ihdr(1, 1, 8, 6, 1)],
      [...signature, ...ihdr(1, 1, 8, 3), ...chunk("IEND", [])],
      [...signature, ...ihdr(0, 1, 8, 6), ...chunk("IEND", [])],
      [...signature, ...chunk("IHDR", [0, 0])],
      [...signature, ...ihdr(1, 1, 8, 6), ...chunk("IDAT", [1, 2, 3]), ...chunk("IEND", [])],
      [...signature, ...ihdr(0x7fffffff, 0x7fffffff, 8, 6), ...chunk("IEND", [])],
    ];
    for (const bytes of bad) {
      expect(() => decodePng(Buffer.from(bytes))).toThrow();
      expect((await driver.ask("decodePng", { bytes })).err).toBeString();
    }
    expect((await driver.ask("decodePng", { bytes: bad[0] })).err).toBe("not a PNG");
  });

  test("what Rust writes, Bun reads back; and the other way round", async () => {
    const data = Array.from({ length: 5 * 3 * 4 }, (_, i) => (i * 37) & 0xff);
    const written = await driver.out("encodePng", { width: 5, height: 3, data });
    expect([...decodePng(Buffer.from(written)).data]).toEqual(data);
    const bun = [...encodePng({ width: 5, height: 3, data: Uint8Array.from(data) })];
    expect((await driver.out("decodePng", { bytes: bun })).data).toEqual(data);
  });
});

describe("panes", () => {
  const id = canonical.projectPaneId;
  const canon: Record<string, string> = { "/l/a": "/real/a", "/l/b b": "/real/b", "/l/é": "/real/é" };
  const run = async (value: unknown) => {
    const bun = canonical.canonicalPaneSnapshot(value, (p) => canon[p] ?? p, NOW);
    await same("canonical", { value, canon, now: NOW }, { value: bun.value, pairs: bun.pairs, renames: canonical.projectPanesKeyRenames(bun.pairs) }, { projectPanesKey });
  };

  test("canonical snapshot", async () => {
    await run(null);
    await run({ panes: [] });
    await run({ panes: { "chat:1": {} } });
    await run({
      panes: { [id("/l/a")]: { projectPath: "/l/a" }, [id("/real/b")]: { n: 1 }, [id("/l/b b")]: { n: 2 }, "project:%zz": {}, [id("/l/é")]: { id: id("/l/é") } },
      groups: { g1: { paneIds: [id("/l/a"), id("/real/a"), id("/l/b b"), 3] }, g2: { paneIds: [id("/real/b"), "x", "x"] }, g3: 1 },
      closedStack: [{ projectPath: "/l/a", id: id("/l/a") }],
      sizes: { [id("/l/a")]: 3 },
      tombstones: { [id("/l/a")]: { at: 1 } },
      tombstoneSeqs: { "/l/a": 4 },
      order: ["a", "a", id("/l/a")],
    });
    for (const [path, pane] of [["/a b/é#?&", "project:%2Fa%20b"], ["", "project:"], ["x!'()*~", "project:%C3%A9"], ["p", "project:%C3"], ["p", "project:%"], ["p", "chat:1"], ["p", "project:%F0%9F%98%80"], ["p", "project:%ED%A0%80"]]) {
      await same("paneId", { path, id: pane }, [canonical.projectPaneId(path!), canonical.projectPathOfPaneId(pane!)]);
    }
  });

  test("retirement cascade", async () => {
    const next = {
      tombstones: { a: 5, b: { at: 6, seq: 1 }, c: { at: "x" }, d: null, live: 7, e: 8, f: 9, constructor: 1, g: 2 },
      panes: { live: {}, back: { topicId: "t9", terminalSessionId: "" }, marked: {} },
      closedStack: [null, { id: "a", pane: { topicId: "t1" }, terminal: { sessionId: "s1" } }, { id: "b", topicId: "t2", pane: 1 }, { id: "a", pane: { topicId: "no" } }],
    };
    next.tombstones["marked" as "a"] = 3;
    const prev = { panes: { e: { topicId: "t3", terminalSessionId: "s3" }, f: null } };
    const already = ["back", "marked", "gone", "g"];
    for (const [p, n] of [[prev, next], [null, next], [prev, null], [prev, {}], [prev, []]] as const) {
      await same("cascade", { prev: p, next: n, already }, computeCascade({ prev: p, next: n, alreadyRetired: new Set(already) }));
    }
  });
});

describe("browser pane", () => {
  test("where the pane landed", async () => {
    const pairs = [["/api/media?path=%2Fa", "http://h:1/api/media?path=%2Fa"], ["/api/media?path=a", "http://h/other"], ["/a", ""], ["/a", "not a url"], ["/a?", "http://h/a"], ["http://x", "http://y/"], ["http://x", "about:blank"], ["about:blank", "about:blank"], ["http://x", "  ABOUT:NEWTAB "], ["", ""]];
    for (const [requested, reached] of pairs) await same("nav", { requested, reached }, [settledUrl(requested!, reached!), blankPaneFailure(requested!, reached!)]);
  });

  const shot = join(root, "shot.png");
  writeFileSync(shot, "png");

  interface World {
    attached: boolean[];
    opened?: { result?: unknown; throw?: { error?: boolean; message?: string; text?: string } };
    shot?: { result?: unknown; throw?: { text: string } };
    warning?: string;
    live?: string;
    paneAttached?: boolean;
    taskTopic?: boolean;
  }
  const fakes = (world: World, log: unknown[]): Ports => {
    const attached = [...world.attached];
    return {
      announce: (url) => void log.push(["announce", url]),
      broadcast: (m) => void log.push(["broadcast", m]),
      waitForAttachedPane: (c, ms) => (log.push(["wait", c, ms]), attached.shift() ?? false),
      dispatch: (tool, args, c) => (log.push(["dispatch", tool, args, c]), tool === "browser_open" ? world.opened ?? { result: {} } : world.shot ?? { result: {} }),
      portWarning: (url, project) => (log.push(["port", url, project]), world.warning ?? null),
      isMediaRef: (url) => isMediaRef(url),
      liveUrl: () => world.live ?? null,
      paneAttachedTo: () => world.paneAttached ?? false,
      markNavigated: (t) => void log.push(["navigated", t]),
      isTaskTopic: () => world.taskTopic ?? false,
      isAgentOwned: (t) => isAgentOwnedTopic(t),
    };
  };
  const bunFlow = (ports: Ports) =>
    makeOpenPaneFlow({
      json: (body, status = 200) => Response.json(body, { status }),
      broadcastToAll: (m) => void ports.broadcast!(m),
      waitForAttachedPane: async (c, ms) => ports.waitForAttachedPane!(c, ms) as boolean,
      paneWaitMs: 100,
      portOwnershipWarning: async (url, p) => (ports.portWarning!(url, p) as string | null) ?? undefined,
      dispatch: (async (tool: string, args: unknown, c: string) => {
        const r = ports.dispatch!(tool, args, c) as { result?: unknown; throw?: { error?: boolean; message?: string; text?: string } };
        if (r.throw) throw r.throw.error ? new Error(r.throw.message) : r.throw.text;
        return r.result;
      }) as never,
    });
  const stamp = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/opened\/\d+-/g, "opened/N-"));

  const worlds: Array<[World, Record<string, unknown>]> = [
    [{ attached: [true], opened: { result: { url: "http://a/b", title: "T" } }, shot: { result: { path: shot } } }, {}],
    [{ attached: [false, true], opened: { result: { url: "http://redirect/" } }, warning: "port!" }, { title: "Given", surface: "card" }],
    [{ attached: [false, false] }, { forceOpen: false, surface: "agent" }],
    [{ attached: [false, false] }, { projectPath: "/p", surface: "terminal" }],
    [{ attached: [true], opened: { result: { error: "nope" } } }, {}],
    [{ attached: [true], opened: { result: { error: "nope" } }, warning: "w" }, { navigationFatal: false }],
    [{ attached: [true], opened: { throw: { error: true, message: "boom" } } }, {}],
    [{ attached: [false], opened: { throw: { text: "raw" } } }, { navigationFatal: false }],
    [{ attached: [true], opened: { result: { url: "about:blank" } } }, {}],
    [{ attached: [true], opened: { result: { url: "about:blank" } } }, { navigationFatal: false }],
    [{ attached: [true] }, { url: "/api/media?path=%2Fx%2Fy.PNG" }],
    [{ attached: [true], shot: { result: { path: shot, error: "e" } } }, { url: "/api/media?path=%2Fx.html" }],
    [{ attached: [true], shot: { result: { path: join(root, "gone.png") } } }, {}],
    [{ attached: [true], shot: { throw: { text: "x" } } }, { url: "/api/media?path=%zz" }],
  ];

  test("the opening sequence: same effects, same answer", async () => {
    process.env.TOPICS_HOME = join(root, "bun-home");
    for (const [world, extra] of worlds) {
      const options = { contextId: "c1", url: "http://x/", projectPath: null, ...extra };
      const bunLog: unknown[] = [];
      const ports = fakes(world, bunLog);
      const res = await bunFlow(ports)({ ...options, service: {} as never, announce: (u) => void ports.announce!(u) } as never);
      const bun = { status: res.status, body: await res.json() };
      const rustLog: unknown[] = [];
      const rust = await driver.out("openPane", { options, home: join(root, "bun-home"), now: Date.now() }, fakes(world, rustLog));
      expect(stamp(rust)).toEqual(stamp(bun));
      expect(rustLog).toEqual(plain(bunLog));
      if (bun.body.media?.includes("opened")) expect(readFileSync(rust.body.media, "utf8")).toBe("png");
    }
    delete process.env.TOPICS_HOME;
  });

  test("auto-open and focus", async () => {
    const attempts = new Map<string, number>();
    const topic = { id: "t1", projectPath: "/p", browserState: { url: "http://kept/" } };
    const cases: Array<[World, Record<string, unknown>]> = [
      [{ attached: [true] }, {}],
      [{ attached: [true] }, {}],
      [{ attached: [true] }, { contextId: "c2", now: 0 }],
      [{ attached: [true] }, { now: 61_000 }],
      [{ attached: [true], live: "about:blank" }, { contextId: "c3" }],
      [{ attached: [true], live: "http://live/" }, { contextId: "c4" }],
      [{ attached: [true] }, { contextId: "term-1" }],
      [{ attached: [true] }, { contextId: "c5", toolName: "browser_status" }],
      [{ attached: [true], paneAttached: true }, { contextId: "c6" }],
      [{ attached: [true], taskTopic: true }, { contextId: "c7" }],
      [{ attached: [true] }, { contextId: "c8", hasOverride: true }],
      [{ attached: [true] }, { contextId: "c9", topic: null }],
      [{ attached: [true] }, { contextId: "c10", topic: { id: "t2" } }],
    ];
    for (const [world, extra] of cases) {
      const op = { contextId: "c1", toolName: "browser_eval", hasOverride: false, topic, now: 0, ...extra } as any;
      const bunLog: unknown[] = [];
      const ports = fakes(world, bunLog);
      await maybeOpenPaneForPageOp(
        { paneAttachedTo: () => ports.paneAttachedTo!() as boolean, openPaneFlow: bunFlow(ports), markNavigated: (t) => void ports.markNavigated!(t), isTaskTopic: () => ports.isTaskTopic!() as boolean, attempts, now: () => op.now },
        { ...op, service: { getUrl: () => ({ url: world.live }) } as never, announce: (u: string) => void ports.announce!(u) },
      );
      const rustLog: unknown[] = [];
      await driver.out("autoOpen", { ...op, home: join(root, "rust-home") }, fakes(world, rustLog));
      expect(rustLog).toEqual(plain(bunLog));
    }
    for (const attached of [[true], [false, true], [false, false]]) {
      const bunLog: unknown[] = [];
      const ports = fakes({ attached, live: "http://l/" }, bunLog);
      const bun = await makeFocusPaneFlow({ broadcastToAll: (m) => void ports.broadcast!(m), waitForAttachedPane: async (c, ms) => ports.waitForAttachedPane!(c, ms) as boolean, paneWaitMs: 100, currentUrl: () => "http://l/" })("c1");
      const rustLog: unknown[] = [];
      await same("focus", { contextId: "c1" }, bun, fakes({ attached, live: "http://l/" }, rustLog));
      expect(rustLog).toEqual(plain(bunLog));
    }
  });

  test("login requests and login-done", async () => {
    resetDetachedLogins();
    const bunLog: unknown[] = [];
    const rustLog: unknown[] = [];
    const topicOf = (key: string) => (key === "k 1" ? "t1" : null);
    const ports = (log: unknown[]): Ports => ({
      broadcast: (m) => void log.push(m),
      topicBySessionKey: topicOf,
      recordNotice: (c, url, topic) => void log.push(["notice", c, url, topic]),
    });
    // The notice goes to Bun's attention store: compare its arguments only.
    const deps = (now: number) => ({ broadcastToAll: (m: unknown) => void bunLog.push(m), getTopicBySessionKey: (k: string) => (topicOf(k) ? { id: topicOf(k)! } : null), now: () => now });
    const request = async (args: any, now: number) => {
      const before = bunLog.length;
      let failed = false;
      try {
        announceLoginRequest(deps(now), args);
      } catch {
        failed = bunLog.length === before;
      }
      if (!failed) bunLog.push(["notice", args.contextId, args.url, args.topicId ?? (args.sessionKey ? topicOf(decodeURIComponent(args.sessionKey)) : null) ?? null]);
      const reply = await driver.ask("loginRequest", { ...args, now }, ports(rustLog));
      expect(reply.err !== undefined).toBe(failed);
    };
    const done = async (pathname: string, method: string, body: unknown, tokenOk: boolean, now: number) => {
      const readJSON = async () => body;
      let bun: unknown;
      let failed = false;
      try {
        const res = await routeLoginDone(new Request("http://x" + "/"), pathname, method, {
          ...deps(now), readJSON, tokenOk: () => tokenOk, json: (d, s = 200) => Response.json(d, { status: s }),
          matchRoute: (path, pattern) => {
            const a = pattern.split("/");
            const b = path.split("/");
            if (a.length !== b.length) return null;
            const out: Record<string, string> = {};
            for (let i = 0; i < a.length; i++) {
              if (a[i]!.startsWith(":")) out[a[i]!.slice(1)] = decodeURIComponent(b[i]!);
              else if (a[i] !== b[i]) return null;
            }
            return out;
          },
        });
        bun = res && { status: res.status, body: await res.json() };
      } catch {
        failed = true;
      }
      // `routeLoginDone` reads the clock itself.
      const reply = await driver.ask("loginDone", { pathname, method, body, tokenOk, now }, ports(rustLog));
      expect(reply.err !== undefined).toBe(failed);
      if (!failed) expect(reply.out).toEqual(plain(bun));
    };
    const real = Date.now();
    await request({ contextId: "a", url: "u", detached: true, topicId: "t1" }, real);
    await request({ contextId: "b", url: "u", detached: true, sessionKey: "k%201" }, real + 1);
    await request({ contextId: "c", url: "u", detached: false, sessionKey: "nobody" }, real);
    await request({ contextId: "c", url: "u", detached: true }, real);
    await request({ contextId: "c", url: "u", detached: true, sessionKey: "%zz" }, real);
    await done("/api/topics/t1/browser/login-done", "GET", { contextId: "a" }, true, real);
    await done("/api/topics/t1/browser/login-done", "POST", { contextId: "a" }, false, real);
    await done("/api/topics/t1/browser/login-done", "POST", {}, true, real);
    await done("/api/topics/t1/browser/login-done", "POST", null, true, real);
    await done("/api/topics/t1/browser/other", "POST", null, true, real);
    await done("/api/sessions/%zz/browser/login-done", "POST", { contextId: "a" }, true, real);
    await done("/api/topics/t1/browser/login-done", "POST", { contextId: "zz" }, true, real);
    await done("/api/sessions/k%201/browser/login-done", "POST", { contextId: "b", reason: "timeout" }, true, real);
    await done("/api/topics/t1/browser/login-done", "POST", { contextId: "a" }, true, real);
    await request({ contextId: "d", url: "u", detached: true, topicId: "t1" }, real + 2);
    await request({ contextId: "e", url: "u", detached: true, topicId: "t1" }, real + 32 * 60_000 + 3);
    expect(rustLog).toEqual(plain(bunLog));
  });

  test("tab resolver contexts", async () => {
    const contexts = [{ id: "a", url: "u", title: "t", extra: 1 }, { id: "b" }];
    await same("tabContexts", { contexts }, contexts.map((c) => ({ id: c.id, url: c.url, title: c.title })));
    await same("tabContexts", { contexts: null }, null);
  });
});

describe("live hub", () => {
  test("the same frames for the same answers of a fake hub", async () => {
    const agent = (i: number, via: string) => ({ provider: "p", model: "m", kind: "k", depth: i % 2, work: i % 3 ? `w${i}` : "", title: "t", startedAt: 1_000_000 + i, lastActivity: "x", use: { tokens: 123456 + i, pct: 33.333, hourTokens: 987 + i }, open: { url: i % 2 ? "https://a" : "file://b", via } });
    const bodies: Record<string, unknown> = {
      pace: { a: 1 },
      live: { projects: [null, 3, { name: "n", title: null, extra: 1, lastSeen: { at: 90_001, provider: "p" }, agents: { count: 14, models: [{ provider: "p", n: 2 }, { n: "x" }, null], opus: 1, opusMs: 70_000, list: [null, ...Array.from({ length: 14 }, (_, i) => agent(i, i ? "x" : "tab Topics"))] } }, { agents: { count: 0 } }] },
      forecast: { at: 1000, providers: [null, { id: "a", status: "s", right: "r", runsOutAt: 2000 }, { level: 2, sub: null, runsOutAt: 90_000_000 }, { level: null }] },
      pc: { pc: "on", why: "3 min" },
      attesa: { items: [{ id: 1 }], other: 2 },
    };
    let clock = 0;
    let answers: (url: string) => unknown = () => null;
    const logs: [unknown[], unknown[]] = [[], []];
    const world = (log: unknown[]) => ({
      get: (url: string) => (log.push(["get", url]), answers(url) as { status: number; body: string; throw?: string }),
      waiting: (items: unknown[] | null) => (log.push(["ingest", items ?? null]), [{ id: "mine" }]),
      broadcast: (f: unknown) => void log.push(["frame", f]),
    });
    const bunWorld = world(logs[0]);
    const bun = createHubLive({
      base: () => "http://hub",
      broadcast: (f) => bunWorld.broadcast(f),
      hasClients: () => true,
      now: () => clock,
      fetchImpl: (async (url: string) => {
        const r = bunWorld.get(url);
        if (r.throw) throw new Error(r.throw);
        return new Response(r.body, { status: r.status });
      }) as never,
      waiting: (() => {
        let items: unknown[] = [];
        return { ingestHubItems: (h: unknown[]) => void (items = bunWorld.waiting(h)), syncCards: () => {}, list: () => items };
      })() as never,
    });
    const rustWorld = world(logs[1]);
    const ports: Ports = { base: () => "http://hub", get: rustWorld.get, broadcast: rustWorld.broadcast, now: () => clock, waiting: (h) => rustWorld.waiting(h) };
    await driver.out("hubNew", { topics: HUB_LIVE_TOPICS }, ports);
    const ok = (url: string) => ({ status: 200, body: JSON.stringify(bodies[url.slice("http://hub/api/".length)] ?? { url }) });
    const step = async (op: "hubTick" | "hubRefresh" | "hubSnapshot", at: number, how: (url: string) => unknown) => {
      clock = at;
      answers = how;
      const mine = op === "hubTick" ? await bun.tick() : op === "hubRefresh" ? await bun.refresh() : await bun.snapshot();
      const theirs = await driver.out(op, {}, ports);
      if (op === "hubSnapshot") expect(theirs).toEqual(plain(mine));
    };
    await step("hubSnapshot", 1_000, ok);
    await step("hubTick", 16_000, ok);
    bodies.pace = { a: 2 };
    bodies.forecast = { providers: [{ id: "a", runsOutAt: 16_000 + 1 }] };
    await step("hubTick", 31_000, ok);
    await step("hubSnapshot", 32_000, ok);
    await step("hubTick", 46_000, () => ({ throw: "down" }));
    await step("hubTick", 61_000, () => ({ throw: "down" }));
    await step("hubSnapshot", 62_000, (u) => (u.endsWith("mac") ? { status: 503, body: "" } : ok(u)));
    await step("hubRefresh", 63_000, ok);
    // The reads of one tick run together in Bun: the order of the frames is the contract, not the order of the requests.
    const of = (log: unknown[], kind: string) => log.filter((e: any) => e[0] === kind);
    expect(of(logs[1], "frame")).toEqual(plain(of(logs[0], "frame")));
    expect(of(logs[1], "get")).toEqual(of(logs[0], "get"));
    expect(of(logs[0], "frame").length).toBeGreaterThan(20);
  });
});

/** The rules of the shared modules, as the Rust side asks for them. */
function planPorts(db: Database, projectNames: Record<string, never> = {}): Ports {
  return {
    isAgentWorking: (d) => isAgentWorking(d),
    awaitsHuman: (c) => awaitsHuman(c),
    isGroupingParent: (t, n) => isGroupingParent(t, n),
    waitOnPerson: (t, comments, ownerNames, now) => !!waitOnPerson(t, comments, { ownerNames, now }),
    reviewMinutes: (p) => { try { return readWorkflowRules(db, p).scheduledReviewMinutes; } catch { return 0; } },
    ownerNames: () => [],
    duplicateGroups: (cards) => findDuplicateGroups(cards).map((g) => [g.survivor.id, g.duplicates.map((d) => d.id)]),
    familyIds: (ids: string[]) => [...new Set([...ids, ...mergedParentMap(familyLinks(loadFamilyRows(db))).values()])],
    familyLabels: (ids: string[], names: Record<string, string>) => {
      const parents = mergedParentMap(familyLinks(loadFamilyRows(db)));
      return ids.map((id) => formatProjectFamilyLabel(projectFamilyLabel(id, parents, (x) => names[x]!)));
    },
    unregisteredProjectName: (id) => unregisteredProjectName(id),
    sortProjectGroups: (items: Array<[string, string, boolean]>) =>
      sortProjectGroups(items.map(([projectId, name, waiting], i) => ({ projectId, name, waiting, i })), (p) => p.name, (p) => p.waiting).map((p) => p.i),
    planSourceKinds: () => PLAN_SOURCE_KINDS,
    projectIdForPath: (p) => projectIdForPath(p),
  };
}

function planDb(): Database {
  const db = freshDb();
  db.run(PLAN_HIERARCHY_DDL);
  return db;
}

let files = 0;
function toFile(db: Database): string {
  const file = join(root, `plan-${files++}.db`);
  writeFileSync(file, db.serialize());
  return file;
}

describe("plan", () => {
  function seed(): Database {
    const db = planDb();
    db.run("PRAGMA foreign_keys = OFF");
    const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
    const task = (id: string, o: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { id, project_id: "p1", text: `card ${id}`, status: "todo", created_at: day(1), updated_at: day(1), ...o };
      const keys = Object.keys(row);
      db.query(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...(keys.map((k) => row[k]) as never[]));
    };
    db.query("INSERT INTO projects (id, name, path) VALUES (?,?,?)").run("row1", "Registered", "/w/registered");
    const reg = projectIdForPath("/w/registered");
    task("done", { status: "done" });
    task("work", { status: "in_progress", dispatch_state: "running", assigned_topic_id: "top1", origin_topic_id: "top2", delivery_branch: "b", delivery_commit: "c", checks_state: "green" });
    task("old", { updated_at: day(30) });
    task("review", { project_id: "waiter", status: "review" });
    task("mom");
    task("kid", { parent_task_id: "mom" });
    task("grandkid", { parent_task_id: "kid" });
    task("orphan", { parent_task_id: "gone" });
    task("loop1", { parent_task_id: "loop2" });
    task("loop2", { parent_task_id: "loop1" });
    task("dup1", { text: "Fix the login button on the settings page" });
    task("dup2", { text: "Fix the login button on the settings page", created_at: day(0) });
    task("closed", { project_id: "shut", status: "done" });
    task("r1", { project_id: reg });
    task("z1", { project_id: "zeta" });
    const a = planService.createArea(db, { projectId: "p1", name: "Auth" }) as any;
    const b = planService.createArea(db, { projectId: "shut", name: "Old" }) as any;
    const m1 = planService.createMilestone(db, { areaId: a.id, title: "Login", owner: "o", targetDate: "2026-12-01" }) as any;
    const m2 = planService.createMilestone(db, { areaId: a.id, title: "Logout" }) as any;
    const m3 = planService.createMilestone(db, { areaId: b.id, title: "Elsewhere" }) as any;
    planService.linkTask(db, "done", m1.id);
    planService.linkTask(db, "work", m1.id);
    planService.linkTask(db, "kid", m2.id);
    db.query("INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('old', ?, ?)").run(m3.id, day(0));
    planService.addSource(db, { taskId: "work", kind: "pr", label: "PR", url: "u" });
    planService.addSource(db, { milestoneId: m1.id, kind: "other", label: "doc" });
    db.query("INSERT INTO task_comments (id, task_id, content, author, created_at) VALUES ('c1', 'mom', 'a question?', 'agent', ?)").run(day(1));
    db.run("PRAGMA foreign_keys = ON");
    return db;
  }

  test("the tree", async () => {
    const db = seed();
    const file = toFile(db);
    const known = ["/w/registered", "/w/other", "/x/other"];
    for (const options of [{}, { includeDone: true }, { projectId: "p1" }, { projectId: "nobody" }, { projectId: "", includeDone: true }]) {
      const bun = planService.buildPlan(db, { ...options, now: NOW, knownDirs: known, ownerNames: [] });
      expect(bun.projects.length > 0).toBe(options.projectId !== "nobody");
      await same("buildPlan", { db: file, ...options, now: NOW, knownDirs: known, ownerNames: [] }, bun, planPorts(db));
    }
  });

  test("families, shared names, grouping parents and who waits for a person", async () => {
    const db = planDb();
    db.run("ALTER TABLE projects ADD COLUMN parent_id TEXT");
    db.run("ALTER TABLE projects ADD COLUMN merge_mode TEXT NOT NULL DEFAULT 'accorpa'");
    const add = db.query("INSERT INTO projects (id, name, path, parent_id) VALUES (?,?,?,?)");
    add.run("m", "Mother", "/w/mother", null);
    add.run("c", "Child", "/w/child", "m");
    add.run("x", "Same", "/w/x", null);
    add.run("y", "Same", "/w/y", null);
    const card = db.query("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, parent_task_id) VALUES (?,?,?,?,?,?,?)");
    const at = "2026-11-06 10:00:00";
    for (const [i, path] of ["/w/mother", "/w/child", "/w/x", "/w/y"].entries()) card.run(`t${i}`, projectIdForPath(path), `task ${i}`, "todo", at, at, null);
    card.run("group", "abc-123", "Grouping", "todo", at, at, null);
    card.run("k1", "abc-123", "one child", "in_progress", at, "2026-10-01", "group");
    card.run("k2", "abc-123", "two child", "review", at, "garbage", "group");
    db.query("INSERT INTO task_comments (id, task_id, content, author, created_at) VALUES ('q', 't2', 'Waits for Ann to decide', 'agent', ?)").run(at);
    const bun = planService.buildPlan(db, { now: NOW, ownerNames: ["Ann"] });
    expect(bun.projects.length).toBe(5);
    await same("buildPlan", { db: toFile(db), now: NOW, ownerNames: ["Ann"], knownDirs: [] }, bun, planPorts(db));
  });

  test("the routes: same statuses, same bodies, same rows, errors included", async () => {
    const bunDb = seed();
    const file = toFile(bunDb);
    const router = createPlanRouter({
      db: bunDb,
      json: (d: unknown, s = 200) => Response.json(d, { status: s }),
      readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
      matchRoute: (path: string, pattern: string) => {
        const a = pattern.split("/");
        const b = path.split("/");
        if (a.length !== b.length) return null;
        const out: Record<string, string> = {};
        for (let i = 0; i < a.length; i++) {
          if (a[i]!.startsWith(":")) out[a[i]!.slice(1)] = decodeURIComponent(b[i]!);
          else if (a[i] !== b[i]) return null;
        }
        return out;
      },
    } as never);
    const ids: Record<"bun" | "rust", string[]> = { bun: [], rust: [] };
    const fill = (side: "bun" | "rust", s: string) => s.replace(/\$(\d)/g, (_, n) => ids[side][+n] ?? "none");
    const clean = (side: "bun" | "rust", v: unknown) => {
      let text = JSON.stringify(v ?? null);
      ids[side].forEach((id, n) => (text = text.split(id).join(`$${n}`)));
      return JSON.parse(text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "T").replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "ID"));
    };
    const call = async (method: string, pathname: string, body?: unknown, raw?: string) => {
      const sent = body === undefined ? raw : JSON.stringify(body);
      const req = new Request("http://x/", { method: "POST", body: sent === undefined ? undefined : fill("bun", sent) });
      let bun: { status: number; body: unknown } | null = null;
      try {
        const res = await router(req, new URL("http://x" + fill("bun", pathname)), fill("bun", pathname).split("?")[0]!, method);
        bun = res && { status: res.status, body: await res.json() };
      } catch {
        bun = { status: 500, body: undefined };
      }
      let parsed: unknown = null;
      try { parsed = sent === undefined ? null : JSON.parse(fill("rust", sent)); } catch { /* unreadable */ }
      const url = new URL("http://x" + fill("rust", pathname));
      const rust = await driver.out("planRequest", {
        db: file, method, pathname: fill("rust", pathname).split("?")[0], body: parsed,
        projectId: url.searchParams.get("projectId"), includeDone: url.searchParams.get("includeDone"), knownDirs: [],
      }, planPorts(bunDb));
      for (const [side, reply] of [["bun", bun], ["rust", rust]] as const) {
        const id = (reply?.body as { id?: string } | undefined)?.id;
        if (method === "POST" && id) ids[side].push(id);
      }
      expect({ method, pathname, reply: clean("rust", rust) }).toEqual({ method, pathname, reply: clean("bun", bun) });
    };

    await call("GET", "/api/other");
    await call("GET", "/api/planx");
    await call("POST", "/api/plan/areas", { projectId: "p1", name: "  Billing " }); // $0
    await call("POST", "/api/plan/areas", { projectId: "p2", name: "B" }); // $1
    await call("POST", "/api/plan/areas", { name: "x" });
    await call("POST", "/api/plan/areas", { projectId: "p1", name: "   " });
    await call("POST", "/api/plan/areas", { projectId: 3, name: "x" });
    await call("POST", "/api/plan/areas", undefined, "not json");
    await call("POST", "/api/plan/areas", [1]);
    await call("PATCH", "/api/plan/areas/$0", { name: "Money", position: 7 });
    await call("PATCH", "/api/plan/areas/$0", { position: "x" });
    await call("PATCH", "/api/plan/areas/$0", { name: null });
    await call("PATCH", "/api/plan/areas/nope", {});
    await call("POST", "/api/plan/milestones", { areaId: "$0", title: "M", owner: " o ", targetDate: "" }); // $2
    await call("POST", "/api/plan/milestones", { areaId: "nope", title: "M" });
    await call("POST", "/api/plan/milestones", { areaId: "$0" });
    await call("POST", "/api/plan/milestones", { areaId: "$0", title: "M", owner: 1 });
    await call("PATCH", "/api/plan/milestones/$2", { title: "N", status: "done", position: 2.5, owner: null });
    await call("PATCH", "/api/plan/milestones/$2", { status: "nope" });
    await call("PATCH", "/api/plan/milestones/$2", { status: null });
    await call("PATCH", "/api/plan/milestones/$2", { title: "" });
    await call("PATCH", "/api/plan/milestones/$2", { areaId: "$1" });
    await call("PATCH", "/api/plan/milestones/$2", { areaId: "nope" });
    await call("PATCH", "/api/plan/milestones/$2", { areaId: 4 });
    await call("PATCH", "/api/plan/milestones/nope", {});
    await call("PUT", "/api/plan/links/mom", { milestoneId: "$2" });
    await call("PUT", "/api/plan/links/mom", { milestoneId: "$2" });
    await call("PUT", "/api/plan/links/mom", {});
    await call("PUT", "/api/plan/links/nope", { milestoneId: "$2" });
    await call("PUT", "/api/plan/links/mom", { milestoneId: "nope" });
    await call("PUT", "/api/plan/links/z1", { milestoneId: "$2" });
    await call("POST", "/api/plan/sources", { taskId: "mom", kind: "cron", label: "l", url: "u" }); // $3
    await call("POST", "/api/plan/sources", { milestoneId: "$2", kind: "pr", label: "l" }); // $4
    await call("POST", "/api/plan/sources", { taskId: "mom", milestoneId: "$2", kind: "pr", label: "l" });
    await call("POST", "/api/plan/sources", { kind: "pr", label: "l" });
    await call("POST", "/api/plan/sources", { taskId: "mom", kind: "no", label: "l" });
    await call("POST", "/api/plan/sources", { taskId: "mom", label: "l" });
    await call("POST", "/api/plan/sources", { taskId: "mom", kind: "pr" });
    await call("POST", "/api/plan/sources", { taskId: "nope", kind: "pr", label: "l" });
    await call("POST", "/api/plan/sources", { milestoneId: "nope", kind: "pr", label: "l" });
    await call("POST", "/api/plan/sources", { taskId: "mom", kind: "pr", label: "l", url: 2 });
    await call("DELETE", "/api/plan/sources/$3");
    await call("DELETE", "/api/plan/sources/$3");
    await call("DELETE", "/api/plan/links/mom");
    await call("DELETE", "/api/plan/milestones/$2");
    await call("DELETE", "/api/plan/milestones/$2");
    await call("DELETE", "/api/plan/areas/$1");
    await call("DELETE", "/api/plan/areas/$1");
    await call("DELETE", "/api/plan/areas/%zz");
    await call("GET", "/api/plan/areas/x");
    await call("PUT", "/api/plan");

    const dump = (db: Database, side: "bun" | "rust") =>
      ["plan_areas", "plan_milestones", "plan_task_links", "plan_sources"].map((t) =>
        (clean(side, db.query(`SELECT * FROM ${t}`).all()) as object[]).map((r) => JSON.stringify(r)).sort(),
      );
    const after = new Database(file);
    expect(dump(after, "rust")).toEqual(dump(bunDb, "bun"));
    after.close();
  });
});

describe("projects", () => {
  const ports: Ports = { projectIdForPath: (p) => projectIdForPath(p) };

  test("names and the picker", async () => {
    const registered = [
      { id: "r1", name: "Shop", path: "/a/shop/", archived: 0 },
      { id: "r2", name: "  ", path: "/b/web", archived: 0 },
      { id: "r3", name: "web", path: "/c/x", archived: 0 },
      { id: "r4", name: null, path: null, archived: 0 },
      { id: "r5", name: "web", path: "/d/old", archived: 1 },
      { id: "r6", name: "Dup", path: "/a/shop", archived: 0 },
    ];
    const dirs = ["/a/shop", "/e/web", 3, "relative", "/", "/f/Éclair", "/f/eclair", "/f/Zed", "/f/_tmp", "/f/a10", "/f/a2", "/a/shop/"];
    const bun = displayName.buildProjectNames(registered, dirs as string[]);
    await same("projectNames", { registered, dirs }, { entries: [...bun], picker: displayName.listPickerProjects(registered, dirs) }, ports);
    for (const [path, name] of [[null, null], ["/a/b/", ""], ["/", null], [null, " x "], ["", null]]) {
      await same("displayName", { path, name }, displayName.projectDisplayName(path, name));
    }
  });

  test("names sort as localeCompare reads them", async () => {
    const names = ["a", "B", "Zed", "zeta", "_x", "-y", ".env", "a-b", "a_b", "a.b", "a b", "a1", "a10", "a2", "é", "e", "f", "Èlan", "README.md", "(x)", "[y]", "@z", "#h", "+p", "~t", "$d", "ß", "ss", "Å", "ø", "ñ", "中", "я", "α"];
    await same("compare", { names }, [...names].sort((a, b) => a.localeCompare(b)));
  });

  test("family backfill", async () => {
    const seed = (columns: boolean) => {
      const db = new Database(":memory:");
      db.run(`CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, name TEXT, path TEXT, archived INTEGER DEFAULT 0, updated_at TEXT${columns ? ", parent_id TEXT, merge_mode TEXT NOT NULL DEFAULT 'accorpa'" : ""})`);
      db.run("CREATE TABLE worktrees (abs_path TEXT, project_id TEXT)");
      const add = db.query("INSERT INTO projects (id, slug, name, path, archived) VALUES (?,?,?,?,?)");
      const base = join(root, "family");
      add.run("main", "main", "Main", `${base}/repo`, 0);
      add.run("wt", "wt", "Wt", `${base}/.topics/worktrees/repo/card-1`, 0);
      add.run("lost", "lost", "Lost", `${base}/.topics/worktrees/nobody/card-2`, 0);
      add.run("apart", "apart", "Apart", `${base}/.topics/worktrees/repo/card-3`, 0);
      add.run("tabled", "tabled", "Tabled", `${base}/elsewhere/worktrees/x/card-4`, 0);
      add.run("gone", "gone", "Gone", `${base}/.topics/worktrees/repo/card-5`, 1);
      db.run(`INSERT INTO worktrees VALUES ('${base}/elsewhere/worktrees/x/card-4', 'main')`);
      if (columns) db.run("UPDATE projects SET merge_mode = 'separa' WHERE id = 'apart'");
      return db;
    };
    const owner = (db: Database) => (p: string) => (db.query("SELECT project_id FROM worktrees WHERE abs_path = ? LIMIT 1").get(p) as { project_id: string } | null)?.project_id ?? null;
    for (const [columns, apply] of [[true, true], [true, false], [false, true]] as const) {
      const bunDb = seed(columns);
      const rustDb = seed(columns);
      const lookup = { worktreeOwner: owner(rustDb) };
      const fakes: Ports = {
        familyRows: () => loadFamilyRows(rustDb),
        slugs: () => (columns ? Object.fromEntries((rustDb.query("SELECT id, slug FROM projects").all() as any[]).map((r) => [r.id, r.slug])) : null),
        projectsInsideWorktrees: (rows) => projectsInsideWorktrees(rows, lookup),
        canonicalProjectFor: (path, rows) => canonicalProjectFor(path, rows, lookup),
        refusesParent: (family, child, parent) => refuseParent(family, child, parent) !== null,
        setParent: (child, parent) => void rustDb.query("UPDATE projects SET parent_id = ?, merge_mode = 'accorpa' WHERE id = ? AND parent_id IS NULL AND merge_mode <> 'separa'").run(parent, child),
      };
      await same("backfill", { apply }, backfillProjectParents(bunDb, { apply }), fakes);
      const dump = (db: Database) => db.query(`SELECT id${columns ? ", parent_id, merge_mode" : ""} FROM projects ORDER BY id`).all();
      expect(dump(rustDb)).toEqual(dump(bunDb));
    }
  });

  test("path tokens", async () => {
    const values = [null, 1, "none", '{"a":"project:%2Fhome%2Fx","b":["project:/home/y y","project:relative"]}', '"project:C:\\\\Users\\\\a"', '"project:C%3A%5CUsers%5Ca"', '"project:/bad%zz","project:/q\\"uote"', "project:%2f", "project:d:/x project:/z"];
    for (const value of values) await same("tokens", { value }, projectPathTokensIn(value));
  });

  test("known directories", async () => {
    const base = join(root, "known");
    const workspace = join(base, "workspace");
    for (const d of ["reg", "topic", "wt", "term", "ui", "workspace/marked/.git", "workspace/plain", "reg/sub", "reg-secret"]) mkdirSync(join(base, d), { recursive: true });
    writeFileSync(join(base, "workspace/marked/package.json"), "{}");
    symlinkSync(join(base, "topic"), join(base, "link"));
    const projects = [{ path: join(base, "reg") }, { path: homeDir() }, { path: "/" }, {}];
    const topics = [join(base, "link"), join(base, "topic"), join(base, "gone"), ""];
    const worktrees = [{ absPath: join(base, "wt") }, { absPath: 3 }];
    const terminals = [{ cwd: join(base, "term") }, { cwd: null }];
    const uiValues = [{ value: `{"x":"project:${encodeURIComponent(join(base, "ui"))}"}` }, { value: null }];
    for (const broken of [false, true]) {
      const inputs = new Set<string>();
      const fail = () => { throw new Error("no table"); };
      const dirs = knownProjectDirs({
        db: { query: (sql: string) => ({ all: () => (sql.includes("terminal") ? (broken ? fail() : terminals) : uiValues) }) },
        loadTopics: () => ({ topics: {} }),
        topicProjectPaths: () => topics,
        worktreeStore: { list: () => worktrees },
        projectStore: { list: () => (broken ? fail() : projects) },
        workspaceDir: workspace,
      }, inputs);
      for (const probe of [join(base, "reg/sub"), join(base, "reg-secret"), join(base, "topic"), "/etc"]) {
        await same("knownDirs", { probe }, { dirs: [...dirs], inputs: [...inputs], inside: isInsideKnownProject(probe, dirs) }, {
          projectStorePaths: () => (broken ? null : projects.map((p: any) => p.path ?? null)),
          topicPaths: () => topics,
          worktreePaths: () => worktrees.map((w) => w.absPath),
          terminalCwds: () => (broken ? null : terminals.map((t) => t.cwd)),
          uiStateValues: () => uiValues.map((u) => u.value),
          workspaceProjects: () => scanWorkspaceProjects(workspace),
          homeDir: () => homeDir(),
          isBroadCwd: (dir, home) => isBroadCwd(dir, home),
        });
      }
    }
    const db = new Database(join(base, "topics.db"));
    db.run("CREATE TABLE topics (project_path TEXT)");
    db.run("INSERT INTO topics VALUES ('/a'), ('/a'), (''), (NULL), ('/b')");
    await same("topicPaths", { db: join(base, "topics.db") }, topicProjectPathsOf(db));
    expect((await driver.ask("topicPaths", { db: join(base, "none.db") })).err).toBeString();
  });
});

describe("standalone view", () => {
  const viewPorts: Ports = {
    escapeHtml: (s) => escapeHtml(s),
    rankMetrics: (o) => rankMetrics(o),
    metricLabelsInOrder: (o) => metricLabelsInOrder(o),
    rankColumns: (s) => rankColumns(s),
    groupStepsByDay: (s) => groupStepsByDay(s),
    cellText: (v, c, l) => cellText(v, c, l),
    formatPrice: (a, c, l) => formatPrice(a, c, l),
    formatPriceNote: (p, l) => formatPriceNote(p, l),
    word: (language, key) => (language === "en" ? VIEWS_EN : VIEWS_IT)[key] ?? VIEWS_IT[key] ?? null,
  };
  const link = { url: 'https://x/?a=1&b="2"', label: "<l>" };
  const price = { amount: 1234.5, currency: "EUR", note: "a night" };
  const specs: any[] = [
    {
      view: "compare", title: "Stays <&>", subtitle: "s", verdict: "v'",
      options: [
        { title: "A", recommended: true, price, subtitle: "sub", link, images: [{ src: "p.jpg", caption: "c\"" }], metrics: [{ label: "m", value: 3, unit: "km" }, { label: "n", value: "x" }], pros: ["p<"], cons: ["c"] },
        { title: "B", images: [{ src: "drop.jpg" }], metrics: [{ label: "m", value: 4.5 }], link: { url: "https://y" } },
        { title: "C", images: [{ src: "q.jpg" }], price: { amount: 0, currency: "USD" } },
      ],
    },
    {
      view: "table", title: "T", footnote: "f<",
      columns: [{ label: "name" }, { label: "km", type: "number", best: "min", align: "end" }, { label: "p", type: "price", currency: "EUR", best: "min" }],
      rows: [{ cells: ["a", 1, 10], recommended: true, note: "n", link }, { cells: ["b", null, 5.5], link: { url: "https://y" } }, { cells: ["c", 3, null] }],
    },
    {
      view: "timeline", title: "Trip",
      steps: [
        { title: "go", time: "08:00", mode: "train", day: "Mon", duration: "2h", price, detail: "d<", link, alternatives: [{ title: "bus", duration: "3h", detail: "slow" }, { title: "walk" }] },
        { title: "end", deadline: true, day: "Mon" },
        { title: "later", day: "Tue", link: { url: "https://y" } },
        { title: "none" },
      ],
    },
  ];

  test("fragment, document and shell are byte for byte Bun's", async () => {
    const imageUrl = (src: string) => (src.startsWith("drop") ? undefined : `/img/${src}`);
    for (const spec of specs) {
      for (const language of ["it", "en"] as const) {
        for (const pageUrl of [undefined, "https://topics/v/1"]) {
          const fragment = view.renderViewFragment(spec, { language, imageUrl, pageUrl });
          await same("view", { spec, language, pageUrl }, [fragment, view.documentOf(spec.title, language, fragment), view.renderViewAppShell(language), view.viewResourceUri("x")], viewPorts);
        }
      }
    }
  });
});
