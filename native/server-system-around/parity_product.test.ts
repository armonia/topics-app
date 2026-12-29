/**
 * Area `product` of the Rust slice against Bun's own code, on the same inputs,
 * errors included. Every port of the Rust side is answered by the real
 * TypeScript function it stands for.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml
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

import { execFileSync } from "node:child_process";
import { startDriver, type Ports } from "./driver_product";
import { createWaitingStore } from "../../server/attention/waiting-items";
import { validateOutbound } from "../../shared/ws-outbound";
import { normalizeViewSpec } from "../../shared/views";
import { doorToDoorTimeline, trainsTable } from "../../tests/e2e/fixtures/trip-views";
import { staysCompare } from "../../tests/e2e/fixtures/sitges-compare";
import * as brief from "../../server/lib/brief-sections";
import * as warn from "../../server/lib/browser-bridge-warn";
import * as httpLog from "../../server/lib/http-log";
import { applyRouteFault, currentRouteFault, readRouteFault, setRouteFault } from "../../server/lib/route-fault";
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
import { announceLoginDone, announceLoginRequest, DETACHED_LOGIN_TTL_MS, resetDetachedLogins, routeLoginDone } from "../../server/routes/browser-login-request";
import { createHubLive } from "../../server/lib/hub-live";
import * as planService from "../../server/services/plan";
import { createPlanRouter } from "../../server/routes/plan";
import { createPlanForecaster } from "../../server/services/plan-forecast";
import { saveBigCard } from "../../server/services/plan-big-card";
import { resolveTaskIdRef } from "../../server/lib/task-id-prefix";
import * as displayName from "../../server/services/project-display-name";
import { backfillProjectParents } from "../../server/services/project-family-backfill";
import { knownProjectDirs, isInsideKnownProject, projectPathTokensIn, topicProjectPathsOf } from "../../server/services/known-project-dirs";
import * as view from "../../server/views/view-html";
import { freshDb } from "../../server/routes/tasks-test-support";
import { PLAN_HIERARCHY_DDL } from "../../server/db/test-schema";
import { readWorkflowRules } from "../../server/services/board-workflow";
import { reviewWaits } from "../../server/services/tasks/review-waits";
import { loadFamilyRows } from "../../server/services/project-family-rows";
import { canonicalProjectFor, projectsInsideWorktrees, scanWorkspaceProjects } from "../../server/services/project-path-resolver";
import { isBroadCwd, homeDir } from "../../server/lib/broad-cwd";
import { isMediaRef } from "../../server/browser-local-file-url";
import { escapeHtml } from "../../server/lib/escape-html";
import { parseStatusEvent, projectIdForPath, isAgentWorking } from "../../shared/board";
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
    // The app answers with the card's own place first, the row's rule after (`Rules` in `wire/system_around.rs`).
    waitOnPerson: (t, comments, ownerNames, now) => !!reviewWaits(db)(t.id, () => waitOnPerson(t, comments, { ownerNames, now })),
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
    resolveCard: (ref: string, project: string) => {
      const found = resolveTaskIdRef(db, ref, project);
      return "conflict" in found ? { conflict: found.conflict.error } : found;
    },
    parseStatusEvent: (content: string) => { const e = parseStatusEvent(content); return e && [e.from, e.to]; },
    projectIdForPath: (p) => projectIdForPath(p),
  };
}

function planDb(): Database {
  const db = freshDb();
  db.run(PLAN_HIERARCHY_DDL);
  // The list of a card's blockers, which the Rust forecast reads.
  db.run(readFileSync(join(import.meta.dir, "../../server/db/migrations/20261226160000-task-blockers.sql"), "utf8"));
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
      broadcastToAll: () => {},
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
        projectId: url.searchParams.get("projectId"), includeDone: url.searchParams.get("includeDone"), view: url.searchParams.get("view"), title: url.searchParams.get("title"), knownDirs: [], author: "agent:unknown",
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
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: " Big  One ", branches: [{ area: "Money", cards: ["mom", "work"] }, { area: null, cards: ["old"] }] });
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: "big one", branches: [{ area: "money", cards: ["work"] }, { area: "New", cards: ["old"] }, { area: null }] });
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: "big one", branches: [{ area: "money", cards: ["z1"] }] });
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: "N", newTitle: "Big one" });
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: "Big one", newTitle: "Bigger", branches: [[]] });
    await call("PUT", "/api/plan/big-cards", [1]);
    await call("GET", "/api/plan/big-cards?projectId=p1");
    await call("GET", "/api/plan/big-cards?projectId=p1&title=BIGGER");
    await call("GET", "/api/plan/comments?projectId=p1");
    await call("GET", "/api/plan/comments?projectId=p1&title=nothing");
    await call("POST", "/api/plan/comments", { projectId: "p1", title: "Bigger" });
    await call("POST", "/api/plan/comments", { projectId: "p1", title: " BIGGER ", content: "  first ", media: ["/tmp/a.png", "rel.png", 3] });
    await call("POST", "/api/plan/comments", { projectId: "p1", title: "bigger", media: ["/tmp/b.png"] });
    await call("PUT", "/api/plan/big-cards", { projectId: "p1", title: "Bigger", newTitle: "Biggest" });
    await call("GET", "/api/plan/comments?projectId=p1&title=biggest");
    await call("POST", "/api/plan/milestones", { areaId: "$0", title: "Solo" });
    await call("POST", "/api/plan/comments", { projectId: "p1", title: "Solo", content: "moves" });
    await call("DELETE", "/api/plan/big-cards?projectId=p1");
    await call("GET", "/api/plan?projectId=p1&includeDone=1&view=goals");
    await call("PUT", "/api/plan/links/old", { milestoneId: "$2" });
    await call("DELETE", "/api/plan/links/mom");
    await call("DELETE", "/api/plan/milestones/$2");
    await call("DELETE", "/api/plan/milestones/$2");
    await call("DELETE", "/api/plan/areas/$1");
    await call("DELETE", "/api/plan/areas/$1");
    await call("DELETE", "/api/plan/areas/%zz");
    await call("GET", "/api/plan/areas/x");
    await call("PUT", "/api/plan");

    const dump = (db: Database, side: "bun" | "rust") =>
      ["plan_areas", "plan_milestones", "plan_task_links", "plan_sources", "plan_loose_cards", "plan_version_comments"].map((t) =>
        (clean(side, db.query(`SELECT * FROM ${t}`).all()) as object[]).map((r) => JSON.stringify(r)).sort(),
      );
    const after = new Database(file);
    expect(dump(after, "rust")).toEqual(dump(bunDb, "bun"));
    after.close();
  });
});

describe("forecast", () => {
  /** A repeatable draw: the same boards on every run. */
  function dice(seed: number) {
    let state = seed;
    return (n: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
  }

  function board(seed: number): Database {
    const db = planDb();
    // A blocker may be a card written after the one it blocks.
    db.run("PRAGMA foreign_keys = OFF");
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    const roll = dice(seed);
    const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
    if (seed % 2) db.run("INSERT INTO board_workflow_rules (scope, scheduled_review_minutes, updated_at) VALUES ('p1', 30, 'now')");
    const one = <T>(list: readonly T[]): T => list[roll(list.length)]!;
    const count = 4 + roll(60);
    for (let i = 0; i < count; i++) {
      const status = one(["done", "done", "done", "todo", "in_progress", "review", "backlog"]);
      const row: Record<string, unknown> = {
        id: `card${i}`, project_id: roll(12) ? "p1" : "p2", text: `card ${i}`, status, created_at: ago(100 + roll(900) / 7), updated_at: ago(roll(90)), archived: roll(15) ? 0 : 1,
        completed_at: status === "done" && roll(12) ? ago(roll(1_000) / 9) : null, parent_task_id: i > 3 && !roll(5) ? `card${roll(i)}` : null,
        dispatch_state: one([null, null, "working", "queued", "waiting", "delivered", "waited_out"]), human_ask: roll(9) ? null : "which one?",
        review_at: status === "review" && roll(3) ? ago(roll(50)) : null, wait_since: roll(3) ? null : ago(roll(70)), blocked_by_task_id: roll(6) ? null : `card${roll(count)}`,
        description: roll(10) ? null : "aspetta: Ann, which color?", // allow-italian: data written by users into task text
      };
      const keys = Object.keys(row);
      db.query(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...(keys.map((k) => row[k]) as never[]));
      for (let c = roll(5); c > 0; c--) {
        const kind = one(["status", "status", "comment"]);
        const content = kind === "status" ? one(["review→done", "review→in_progress", "todo→in_progress", "in_progress→review · ok", "nothing"]) : one(["fine", "```question\nThis or that?\n- this\n- that\n```"]);
        db.query("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?,?,?,?,?,?)").run(`c${i}-${c}`, `card${i}`, one(["agent", "user", "system"]), content, kind, ago(roll(400)));
      }
    }
    const here = (db.query("SELECT id FROM tasks WHERE project_id = 'p1'").all() as { id: string }[]).map((r) => r.id).filter(() => roll(6) > 0);
    const cut = roll(here.length + 1);
    saveBigCard(db, "p1", { title: "Search", branches: [{ area: "API", cards: here.slice(0, cut) }, { area: "UI", cards: here.slice(cut, cut + 6) }, { area: null, cards: here.slice(cut + 6) }] });
    saveBigCard(db, "p1", { title: "Nothing in it", branches: [{ area: "UI" }] });
    if (roll(2)) db.run("INSERT INTO plan_forecasts (project_id, title_key, payload, computed_at) VALUES ('p1', 'gone', '{}', 'x')");
    return db;
  }

  const stored = (db: Database) => db.query("SELECT * FROM plan_forecasts ORDER BY project_id, title_key").all();

  test("a pass over boards drawn at random: the same words, the same rows, and a later one keeps the first estimate", async () => {
    let estimated = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const bunDb = board(seed);
      const file = toFile(bunDb);
      for (const now of [NOW, NOW + 7 * 3_600_000, NOW + 30 * 3_600_000]) {
        const bun = createPlanForecaster(bunDb, { now: () => now, ownerNames: () => ["Ann"] }).pass();
        const rust = await driver.out("forecastPass", { db: file, now }, { ...planPorts(bunDb), ownerNames: () => ["Ann"] });
        expect({ seed, now, told: rust }).toEqual({ seed, now, told: bun });
        const after = new Database(file);
        expect({ seed, now, rows: stored(after) }).toEqual({ seed, now, rows: stored(bunDb) });
        after.close();
        estimated += bun.filter((f) => f.eta90).length;
      }
    }
    // Boards with no pace would compare nothing.
    expect(estimated).toBeGreaterThan(20);
  }, 60_000);

  test("one read computes what was never seen", async () => {
    const bunDb = board(3);
    const file = toFile(bunDb);
    for (const title of ["  search ", "SEARCH", "nowhere"]) {
      const bun = createPlanForecaster(bunDb, { now: () => NOW, ownerNames: () => [] }).read("p1", title);
      expect(await driver.out("forecastRead", { db: file, now: NOW, projectId: "p1", title }, planPorts(bunDb))).toEqual(bun);
    }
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

describe("standalone view", () => {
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

// ---- the cases of Bun's own tests, on both sides ----

describe("cases of the Bun tests: small helpers", () => {
  test("brief sections, muted projects, HTTP line", async () => {
    const raw = { sections: [{ command: "" }, 3, { command: "a" }, { name: "b", command: "b", timeoutSec: 5 }] };
    await same("parseSections", { raw }, brief.parseSections(raw));
    for (const [i, value] of [{ mutedProjects: [] }, { mutedProjects: { "/a": true } }, { mutedProjects: ["/w/alfa", null, 42, "", "/w/beta"] }, { fontSize: 13 }].entries()) {
      const file = join(root, `muted-${i}.db`);
      const db = new Database(file);
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)");
      db.query("INSERT INTO ui_state VALUES ('settings', ?)").run(JSON.stringify(value));
      db.query("INSERT INTO ui_state VALUES ('sidebar-state', ?)").run(JSON.stringify({ mutedProjects: ["/w/no"] }));
      await same("settings", { db: file }, [readMutedProjects(db), tabCloseArchives(db)]);
      db.close();
    }
    for (const path of ["/api/browsers/ctx-1/viewers", "/api/browsers/ctx-1", "/api/topics/streaming", "/api/claude-hooks/pre-tool-use", "/api/history/x", "/api/chat"]) {
      for (const [status, ms] of [[200, httpLog.SLOW_MS], [200, httpLog.SLOW_MS + 1], [404, 5], [409, 3], [500, 900]]) {
        await same("httpLog", { path, method: "POST", status, ms, now: NOW }, httpLog.httpLogLine(new Date(NOW), "POST", path, status!, ms!));
      }
    }
  });

  test("the bridge's error line, the crafted reasons", async () => {
    const texts = [
      "first line\r\nPAGE-DATA second line\n" + "x".repeat(10), "y".repeat(700), "\n  \nthe real reason\nPAGE-DATA", "\x1b[31mred\x1b[0m text\x1b]0;title\x07",
      "first\u2028PAGE-DATA\u2029more", "y".repeat(499) + "\u{1F600}z", "", "\x1b]0;title\x1b\\after", "x\x1b_", "a\x1b_Gf=1;AAAA\x1b\\b", "a\x1bPq#0\x1b\\b",
      "a\x9d0;t\x9cb", "a\x9b31mb", "a\x1b(Bb\x1b7", "reason\x1b", "x\x1b]0;never closed", "first\x85PAGE-DATA", "first\rPAGE-DATA", "first\vPAGE-DATA",
      "first\fPAGE-DATA", "\x9dmojibake\nthe real reason", "\u200b\nreal", "a\u202eb\u2066c", ("\x1b" + ";".repeat(10_000)).repeat(20),
    ];
    const cases: Array<[object, unknown]> = [];
    for (const t of texts) cases.push([{ text: t }, t], [{ error: true, message: t, name: "Error" }, new Error(t)]);
    cases.push(
      [{ error: true, message: "\n", name: "TypeError" }, new TypeError("\n")],
      [{ error: true, message: "", name: "42" }, Object.assign(new Error(""), { name: 42 })],
      [{ error: true, message: "7", name: "Error" }, Object.assign(new Error("x"), { message: 7 })],
      [{ error: true, message: null, name: "TypeError" }, Object.assign(new TypeError("x"), { message: undefined })],
      [{ error: true, message: null, name: "Error" }, Object.assign(new Error("x"), { message: null })],
      [{ text: "Symbol(page)" }, Symbol("page")], [{ text: "null" }, null], [{ text: "undefined" }, undefined],
    );
    const realWarn = console.warn;
    for (const [rust, value] of cases) {
      let line = "";
      console.warn = (l: string) => { line = l; };
      warn.warnBridgeServerError("tool", "ctx", 500, value);
      console.warn = realWarn;
      const [text, warning] = await driver.out("bridge", { reason: rust, now: NOW });
      expect(text).toBe(warn.bridgeErrorText(value));
      expect(warning.slice(warning.indexOf(" tool "))).toBe(line.slice(line.indexOf(" tool ")));
    }
  });

  test("the route fault armed hot delays only the hit path", async () => {
    setRouteFault(null);
    await driver.out("routeFaultHot", { fault: null, path: "/" });
    for (const [fault, path] of [[{ delayMs: 60, pathPrefix: "/api/topics" }, "/api/topics/x"], [{ delayMs: 60, pathPrefix: "/api/topics" }, "/api/other"], [null, "/api/topics"], [{ delayMs: 5, pathPrefix: "/api/all-boards" }, "/api/all-boards/tasks"]] as const) {
      const before = currentRouteFault() !== null;
      setRouteFault(fault);
      const started = performance.now();
      await applyRouteFault(path, currentRouteFault());
      const waited = performance.now() - started;
      const rust = await driver.out("routeFaultHot", { fault, path });
      expect([rust.before, rust.prefix]).toEqual([before, currentRouteFault()?.pathPrefix ?? null]);
      const delayed = !!fault && path.startsWith(fault.pathPrefix);
      for (const ms of [waited, rust.waited]) expect(ms >= (fault?.delayMs ?? 0) - 2).toBe(delayed || !fault);
    }
    setRouteFault(null);
  });
});

describe("cases of the Bun tests: panes", () => {
  const RAW = "/workspace/link/app";
  const CANON = "/workspace/real/app";
  const rawId = canonical.projectPaneId(RAW);
  const canonId = canonical.projectPaneId(CANON);
  const other = canonical.projectPaneId("/home/x/other");
  const rawOnly = (): any => ({
    panes: {
      [rawId]: { id: rawId, type: "project", title: "app", projectPath: RAW, stableKey: rawId, openedSeq: 7 },
      "terminal:t1": { id: "terminal:t1", type: "terminal", title: "sh", terminalSessionId: "s1" },
      [other]: { id: other, type: "project", title: "other", projectPath: "/home/x/other" },
    },
    groups: { "group:default": { id: "group:default", paneIds: ["terminal:t1", rawId, other], splitRatio: 0.5, splitAxis: "horizontal" } },
    groupOrder: ["group:default"],
    focusedPaneId: rawId,
    closedStack: [{ id: "browser:b1", pane: { id: "browser:b1", type: "browser", title: "b" }, projectPath: RAW, level: "project", tabOrderSnapshot: [rawId, "browser:b1"] }],
    tombstones: { "browser:b1": { at: 5, seq: 3 } },
    lastSeq: 9,
  });
  const canon = { [RAW]: CANON };
  const run = async (value: unknown, map: Record<string, string> = canon) => {
    const bun = canonical.canonicalPaneSnapshot(value, (p) => map[p] ?? p, 1000);
    await same("canonical", { value, canon: map, now: 1000 }, { value: bun.value, pairs: bun.pairs, renames: canonical.projectPanesKeyRenames(bun.pairs) }, { projectPanesKey });
    return bun.value;
  };

  test("canonical snapshot", async () => {
    const first = await run(rawOnly());
    await run(first);
    const both = rawOnly();
    both.panes[canonId] = { id: canonId, type: "project", title: "app (real)", projectPath: CANON };
    both.groups["group:split"] = { id: "group:split", paneIds: [canonId], splitRatio: 0.5, splitAxis: "vertical" };
    both.groupOrder = ["group:default", "group:split"];
    await run(both);
    await run(rawOnly(), {});
    for (const v of [null, "x", { groups: {} }, { panes: { "project:%E0%A4%A": { id: "project:%E0%A4%A" } } }]) await run(v);
    const pairs = [{ raw: RAW, canon: CANON }, { raw: RAW, canon: CANON }];
    await same("renames", { pairs }, canonical.projectPanesKeyRenames(pairs), { projectPanesKey });
    await same("cascade", { prev: rawOnly(), next: first, already: ["browser:b1"] }, computeCascade({ prev: rawOnly(), next: first, alreadyRetired: new Set(["browser:b1"]) }));
  });

  test("retirement cascade", async () => {
    const snap = (o: object) => ({ panes: {}, tombstones: {}, closedStack: [], ...o });
    const t = { id: "p1", topicId: "t" };
    const cases: Array<[unknown, unknown, string[]?]> = [
      [snap({ panes: { p1: { id: "p1", topicId: "topic-a" } } }), snap({ tombstones: { p1: { at: 1700, seq: 9 } } })],
      [snap({ panes: { p1: { id: "p1", terminalSessionId: "s1" } } }), snap({ tombstones: { p1: 1234 } })],
      [null, snap({ tombstones: { p1: { at: 10, seq: 1 } }, closedStack: [{ id: "p1", closedAt: 10, pane: { id: "p1" }, topicId: "t9", terminal: { sessionId: "sess-9" } }] })],
      [snap({ panes: { vecchia: { id: "vecchia", topicId: "t-old" } } }), snap({ tombstones: { vecchia: { at: 5, seq: 1 } }, closedStack: [{ id: "altra" }] })],
      [snap({ panes: { util: { id: "util" } } }), snap({ tombstones: { util: { at: 3, seq: 1 } } })],
      [snap({ panes: { p1: t } }), snap({})],
      [null, snap({ panes: { p1: t }, tombstones: { p1: { at: 9, seq: 1 } } })],
      [null, snap({ tombstones: { p1: { at: 1, seq: 1 } } }), ["p1"]],
      [snap({ panes: { p1: t } }), snap({ tombstones: { p1: { seq: 3 } } })],
      [null, "dark"],
      [null, null],
      [null, snap({ panes: { p1: t } }), ["p1"]],
      [snap({ panes: { p1: t } }), snap({ tombstones: { p1: { at: 99, seq: 4 } } })],
      [null, snap({}), ["p1"]],
      [null, snap({ panes: { p1: { id: "p1" } }, tombstones: { p1: { at: 1, seq: 1 } } }), ["p1"]],
    ];
    for (const [prev, next, already = []] of cases) await same("cascade", { prev, next, already }, computeCascade({ prev, next, alreadyRetired: new Set(already) }));
  });
});

describe("cases of the Bun tests: browser pane", () => {
  test("where the pane landed", async () => {
    const REF = "/api/media?path=%2Ftmp%2Fspec.pdf";
    for (const [requested, reached] of [["http://127.0.0.1:8899/x.pdf", "about:blank"], [REF, ""], ["https://example.com", "https://example.com/"], [REF, `http://127.0.0.1:13333${REF}`], ["https://a.test/", "https://b.test/landed"], [REF, "http://127.0.0.1:13333/api/media?path=%2Ftmp%2Fother.pdf"]]) {
      await same("nav", { requested, reached }, [settledUrl(requested!, reached!), blankPaneFailure(requested!, reached!)]);
    }
  });

  test("what the opening leaves, page by page and surface by surface", async () => {
    const shot = join(root, "shot.jpg");
    writeFileSync(shot, "jpg");
    const home = join(root, "shown-home");
    process.env.TOPICS_HOME = home;
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ url: `/api/media?path=${encodeURIComponent("/m/a b.png")}` }, null],
      [{ url: "https://example.com/" }, null],
      [{ url: "https://nope.invalid/", navigationFatal: false }, "about:blank"],
      [{ url: "/api/media?path=%2Fm%2Fpage.html" }, null],
      [{ url: "http://127.0.0.1:5173/a" }, null],
      [{ url: "http://127.0.0.1:5173/b" }, null],
      [{ url: "https://example.com/private" }, "https://example.com/login"],
      [{ url: "https://example.com/", surface: "agent" }, null],
      [{ url: "https://example.com/", surface: "card" }, null],
      [{ url: "https://example.com/", surface: "terminal" }, null],
    ];
    for (const [extra, reached] of cases) {
      const options = { contextId: "ctx", projectPath: null, ...extra } as { url: string; contextId: string; surface?: string; navigationFatal?: boolean; projectPath: null };
      const ports = (log: unknown[]): Ports => ({
        announce: (u) => void log.push(u),
        broadcast: (m) => void log.push(m),
        waitForAttachedPane: () => true,
        dispatch: (tool, args: { url?: string }) => (log.push(tool), { result: tool === "browser_screenshot" ? { path: shot } : { url: reached ?? args.url, title: "T" } }),
        portWarning: () => null,
        isMediaRef: (u) => isMediaRef(u),
      });
      const bunLog: unknown[] = [];
      const bunPorts = ports(bunLog);
      const res = await makeOpenPaneFlow({
        json: (body, status = 200) => Response.json(body, { status }),
        broadcastToAll: (m) => void bunPorts.broadcast!(m),
        waitForAttachedPane: async () => true,
        paneWaitMs: 10,
        portOwnershipWarning: async () => undefined,
        dispatch: (async (tool: string, args: unknown) => (bunPorts.dispatch!(tool, args) as { result: unknown }).result) as never,
      })({ ...options, service: {} as never, announce: (u) => void bunPorts.announce!(u) } as never);
      const rustLog: unknown[] = [];
      const rust = await driver.out("openPane", { options, home, now: Date.now() }, ports(rustLog));
      const stamp = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/opened\/\d+-/g, "opened/N-"));
      expect(stamp(rust)).toEqual(stamp({ status: res.status, body: await res.json() }));
      expect(rustLog).toEqual(bunLog);
    }
    delete process.env.TOPICS_HOME;
  });

  test("auto-open: agent chats stay headless", async () => {
    const attempts = new Map<string, number>();
    const base = { id: "t1", projectPath: "/tmp", browserState: { url: "https://example.com/last" } };
    for (const [i, extra] of [{ mcpPolicy: "bridge-only" }, { parentId: "jarvis-canali" }, {}].entries()) {
      const topic = { ...base, ...extra };
      const contextId = `agent-${i}`;
      let bun = 0;
      await maybeOpenPaneForPageOp(
        { paneAttachedTo: () => false, openPaneFlow: async () => (bun++, new Response("{}")), markNavigated: () => {}, isTaskTopic: () => false, attempts, now: () => 1 },
        { toolName: "browser_screenshot", topic: topic as never, contextId, hasOverride: false, service: { getUrl: () => null } as never, announce: () => {} },
      );
      let rust = 0;
      await driver.out("autoOpen", { toolName: "browser_screenshot", topic, contextId, hasOverride: false, now: 1, home: root }, {
        isTaskTopic: () => false, isAgentOwned: (t) => isAgentOwnedTopic(t), paneAttachedTo: () => false, liveUrl: () => null, markNavigated: () => void rust++,
        announce: () => {}, waitForAttachedPane: () => true, dispatch: () => ({ result: {} }), portWarning: () => null, isMediaRef: () => false, broadcast: () => {},
      });
      expect(rust).toBe(bun);
    }
  });

  test("one detached window per topic, back to main when the wait ends", async () => {
    resetDetachedLogins();
    await driver.out("loginReset");
    const bunLog: unknown[] = [];
    const rustLog: unknown[] = [];
    const topicOf = (key: string) => (key === "sess-jarvis" ? "jarvis" : null);
    const ports: Ports = { broadcast: (m) => void rustLog.push(m), topicBySessionKey: topicOf, recordNotice: () => {} };
    const deps = (now: number) => ({ broadcastToAll: (m: unknown) => void bunLog.push(m), getTopicBySessionKey: (k: string) => (topicOf(k) ? { id: topicOf(k)! } : null), now: () => now });
    let now = Date.now();
    const request = async (args: any) => {
      announceLoginRequest(deps(now), args);
      await driver.out("loginRequest", { ...args, now }, ports);
    };
    const done = async (args: any) => same("loginDoneDirect", { ...args, now }, announceLoginDone(deps(now), args), ports);
    const jarvis = (contextId: string) => ({ contextId, url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    for (const reason of ["logged_in", "timeout"]) {
      await request(jarvis("login-1"));
      await request(jarvis("login-1"));
      await request(jarvis("login-2"));
      await done({ contextId: "login-2", reason, sessionKey: "sess-jarvis" });
      await done({ contextId: "login-1", reason, sessionKey: "sess-jarvis" });
      await request({ contextId: "login-3", url: "u", detached: true, topicId: "fresh-" + reason });
    }
    await request({ contextId: "a", url: "u", detached: false, topicId: "t1" });
    await done({ contextId: "a", reason: "logged_in", topicId: "t1" });
    await request({ contextId: "b", url: "u", detached: true, topicId: "t1" });
    await done({ contextId: "other", reason: "logged_in", topicId: "t1" });
    await request({ contextId: "b2", url: "u", detached: true, topicId: "t2" });
    now += DETACHED_LOGIN_TTL_MS + 1;
    await request({ contextId: "c", url: "u", detached: true, topicId: "t1" });
    await done({ contextId: "b2", reason: "timeout", topicId: "t2" });
    expect(rustLog).toEqual(plain(bunLog));
  });
});

describe("cases of the Bun tests: live hub", () => {
  type Answer = { status: number; body: string; throw?: string };
  const agent = (lastActivity: number, tokens: number) => ({
    kind: "sessione", provider: "claude", model: "Opus", depth: 0, title: "[claude] raw", work: "Seguito T8", startedAt: 1_793_000_040_000, lastActivity,
    use: { tokens, hourTokens: tokens, pct: 0.158 }, open: { url: "claude://claude.ai/epitaxy/x", via: "Claude Code desktop" }, cwd: "/secret",
  });
  const projectRow = (lastActivity: number, tokens: number) => ({
    name: "acme-web", state: "attivo", total: 12, claude: 4, codex: 8, muse: 0, what: "Sito Acme", dir: "~/moves",
    lastSeen: { at: lastActivity, provider: "codex", cwd: "/secret" }, dirMissing: false,
    agents: { count: 1, models: [{ provider: "claude", model: "Opus", n: 1 }], opus: 1, opusMs: 3_600_000, list: [agent(lastActivity, tokens)] },
  });
  const initial = (): Record<string, unknown> => ({
    pace: [{ provider: "claude", pct: 40 }], mac: { cpu: 10 }, services: [], attesa: { items: [] }, alerts: { firing: [] }, gates: { classes: {} },
    "automations/summary": { broken: 0 }, live: { projects: [{ name: "acme-web", total: 12, agents: { count: 1 }, lastSeen: { at: 1 } }] },
    forecast: { at: 1_000, headline: { title: "x" }, providers: [{ id: "claude", status: "corto", level: 2, runsOutAt: 3_601_000, right: "r", sub: "3 account", ends: {} }] },
    pc: { pc: "chiuso", perche: "da 1 min" },
  });

  /** Two readers, one per side, over the same fake hub; each logs its own reads and frames. */
  async function world(base: string | null = "http://hub", waiting?: [ReturnType<typeof createWaitingStore>, ReturnType<typeof createWaitingStore>]) {
    const state = { answers: initial(), down: false, clock: 1_000, attesaLater: null as unknown };
    const logs = [[], []] as [any[], any[]];
    const attesaReads = [0, 0];
    const get = (side: 0 | 1, url: string): Answer => {
      logs[side].push(["get", url]);
      if (state.down) return { status: 0, body: "", throw: "ECONNREFUSED" };
      const path = url.slice("http://hub/api/".length);
      let value = state.answers[path];
      if (path === "attesa" && state.attesaLater && ++attesaReads[side]! > 1) value = state.attesaLater;
      return { status: 200, body: value === undefined ? "" : JSON.stringify(value) };
    };
    const bun = createHubLive({
      base: () => base,
      broadcast: (f) => void logs[0].push(["frame", f]),
      hasClients: () => true,
      now: () => state.clock,
      waiting: waiting?.[0],
      fetchImpl: (async (url: string) => {
        const r = get(0, url);
        if (r.throw) throw new Error(r.throw);
        return new Response(r.body, { status: r.status });
      }) as never,
    });
    const theirs = waiting?.[1];
    const ports: Ports = {
      base: () => base, get: (url) => get(1, url), broadcast: (f) => void logs[1].push(["frame", f]), now: () => state.clock,
      waiting: (items) => {
        if (!theirs) return null;
        if (Array.isArray(items)) theirs.ingestHubItems(items);
        theirs.syncCards();
        return theirs.list();
      },
    };
    await driver.out("hubNew", { topics: HUB_LIVE_TOPICS }, ports);
    // An unreadable body is an error on both sides, but each engine words it its own way.
    const worded = (v: unknown) => JSON.parse(JSON.stringify(v ?? null).replace(/"hub not reachable: (?!ECONNREFUSED)[^"]*(\\"[^"]*)*"/g, '"hub not reachable: <parse>"'));
    // The waiting inbox mints a random id per store.
    const frames = (side: 0 | 1) =>
      worded(logs[side].filter((e) => e[0] === "frame").map((e) => e[1])).map((f: unknown) => JSON.parse(JSON.stringify(f).replace(/"id":"[0-9a-f]{8}"/g, '"id":"ID"')));
    const gets = (side: 0 | 1) => logs[side].filter((e) => e[0] === "get").map((e) => e[1]).sort();
    const check = () => {
      expect(frames(1)).toEqual(frames(0));
      expect(gets(1)).toEqual(gets(0));
      for (const f of frames(1)) expect(validateOutbound(f).ok).toBe(true);
    };
    return {
      state, check, frames, gets,
      async tick() { await bun.tick(); await driver.out("hubTick", {}, ports); check(); },
      async refresh() { await bun.refresh(); await driver.out("hubRefresh", {}, ports); check(); },
      async snapshot() { const mine = await bun.snapshot(); expect(worded(await driver.out("hubSnapshot", {}, ports))).toEqual(worded(mine)); check(); },
      async together(ops: Array<"tick" | "refresh" | "snapshot">, during?: () => void) {
        const running = ops.map((op) => bun[op]());
        during?.();
        await Promise.all(running);
        await driver.out("hubConcurrent", { ops }, ports);
        check();
      },
    };
  }

  test("frames, silence, errors, down, slow topics, snapshot", async () => {
    const w = await world();
    await w.snapshot();
    await w.snapshot();
    await w.tick();
    w.state.answers.mac = { cpu: 90 };
    await w.tick();
    w.state.down = true;
    await w.tick();
    await w.tick();
    w.state.clock += 20_000;
    await w.snapshot();
    w.state.down = false;
    await w.tick();
    w.state.answers.mac = undefined;
    await w.tick();
    w.state.answers = initial();
    w.state.answers.forecast = { at: 9_000, providers: [{ id: "claude", status: "corto", level: 2, runsOutAt: 3_009_000, right: "r", sub: "3 account" }] };
    for (let i = 0; i < 8; i++) await w.tick();
    w.state.down = true;
    await w.tick();
    w.state.down = false;
    w.state.clock += 15_000;
    await w.snapshot();
    expect(w.frames(0).length).toBeGreaterThan(30);
  });

  test("projects coarsened, links dropped, agents outside Topics", async () => {
    const w = await world();
    const t0 = 1_793_000_040_000;
    const tabbed = (via: string | null) => ({ provider: "claude", ...(via ? { open: { via } } : {}) });
    for (const projects of [
      [projectRow(t0 + 1_000, 785_799)],
      [projectRow(t0 + 20_000, 786_100)],
      [{ name: "acme-web", state: "frenato", why: "budget", brake: "Muse → 20:07", total: 12 }],
      [{ name: "x", agents: { count: 1, list: [{ open: { url: "javascript:alert(1)", via: "x" } }] } }],
      [{ name: "a", agents: { count: 3, list: [tabbed("tab Topics"), tabbed(null), tabbed("Claude Code desktop")] } }, { name: "b", agents: { count: 1, list: [{ kind: "codex" }] } }],
    ]) {
      w.state.answers.live = { projects };
      await w.tick();
    }
  });

  test("concurrent reads are shared, a refresh reads anew", async () => {
    const shared = await world();
    await shared.together(["tick", "tick", "tick"]);
    expect(shared.gets(1).length).toBe(HUB_LIVE_TOPICS.length);
    await shared.together(["tick", "snapshot"]);
    const fresh = await world();
    fresh.state.attesaLater = { items: [{ id: "a" }] };
    await fresh.together(["tick", "refresh"]);
    expect(fresh.gets(1).length).toBe(2 * HUB_LIVE_TOPICS.length);
    await fresh.snapshot();
    const after = await world();
    await after.together(["refresh", "tick"]);
  });

  test("no hub means no read", async () => {
    const w = await world(null);
    await w.tick();
    await w.snapshot();
    expect(w.gets(1)).toEqual([]);
  });

  test("the waiting inbox drops an item whose card left review", async () => {
    let card = { status: "review", waits: true };
    const stores = [0, 1].map(() => createWaitingStore({ cardOf: () => card, now: () => 5_000 } as never)) as [ReturnType<typeof createWaitingStore>, ReturnType<typeof createWaitingStore>];
    for (const s of stores) s.open({ tipo: "vista", title: "look", link: "#task=card-abc-123" });
    const w = await world("http://hub", stores);
    const items = () => w.frames(1).filter((f: any) => f.topic === "attesa").at(-1).data.items.length;
    await w.tick();
    expect(items()).toBe(1);
    card = { status: "done", waits: false };
    await w.tick();
    expect(items()).toBe(0);
  });
});

describe("cases of the Bun tests: plan and projects", () => {
  const T0 = NOW;
  const iso = (daysAgo: number) => new Date(T0 - daysAgo * 86_400_000).toISOString();
  function bench() {
    const db = planDb();
    db.run("ALTER TABLE projects ADD COLUMN parent_id TEXT");
    db.run("ALTER TABLE projects ADD COLUMN merge_mode TEXT NOT NULL DEFAULT 'accorpa'");
    let n = 0;
    const set = (id: string, cols: Record<string, unknown>) => {
      db.run("PRAGMA foreign_keys = OFF");
      for (const [k, v] of Object.entries(cols)) db.query(`UPDATE tasks SET ${k} = ? WHERE id = ?`).run(v as never, id);
      db.run("PRAGMA foreign_keys = ON");
    };
    const task = (id: string, o: Record<string, unknown> = {}) => {
      const r: Record<string, unknown> = { id, project_id: "p1", text: `card ${id}`, status: "todo", created_at: iso(1), updated_at: iso(1), ...o };
      db.query(`INSERT INTO tasks (${Object.keys(r).join(",")}) VALUES (${Object.keys(r).map(() => "?").join(",")})`).run(...(Object.values(r) as never[]));
    };
    const comment = (taskId: string, content: string, author = "agent:claude") =>
      db.query("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES (?,?,?,?,?)").run(`c${n++}`, taskId, author, content, iso(0));
    const project = (id: string, name: string | null, path: string | null) => db.query("INSERT INTO projects (id, name, path) VALUES (?,?,?)").run(id, name, path);
    const area = (projectId = "p1") => (planService.createArea(db, { projectId, name: "A" }) as any).id as string;
    const milestone = (areaId: string) => (planService.createMilestone(db, { areaId, title: "M" }) as any).id as string;
    /** Both sides read the same rows. */
    const tree = async (ownerNames: string[] = [], knownDirs: string[] = []) => {
      const file = toFile(db);
      for (const includeDone of [false, true]) {
        const bun = planService.buildPlan(db, { now: T0, ownerNames, knownDirs, includeDone });
        await same("buildPlan", { db: file, now: T0, ownerNames, knownDirs, includeDone }, bun, planPorts(db));
      }
    };
    return { db, set, task, comment, project, area, milestone, tree };
  }

  test("counts, sub-cards, order, folders and names", async () => {
    let b = bench();
    let m = b.milestone(b.area());
    b.task("t1", { status: "done" }); b.task("t2", { status: "in_progress" }); b.task("t3");
    planService.linkTask(b.db, "t1", m); planService.linkTask(b.db, "t2", m);
    await b.tree();

    b = bench();
    m = b.milestone(b.area());
    for (const id of ["mom", "kid", "grandkid", "orphan", "gone"]) b.task(id);
    b.set("kid", { parent_task_id: "mom" }); b.set("grandkid", { parent_task_id: "kid" });
    b.set("orphan", { parent_task_id: "gone" }); b.set("gone", { archived: 1 });
    planService.linkTask(b.db, "mom", m);
    await b.tree();

    b = bench();
    b.task("a1", { project_id: "zeta" }); b.task("b1", { project_id: "alfa" }); b.task("c1", { project_id: "chiuso", status: "done" });
    for (const i of [1, 2, 3]) b.task(`big${i}`, { project_id: "big" });
    b.task("s1", { project_id: "small" }); b.task("s2", { project_id: "small", status: "done" });
    b.area("small");
    await b.tree();
    b.task("w1", { project_id: "waiter", status: "review" });
    await b.tree();

    b = bench();
    b.project("px", "quadra", "/Users/me/Projects/quadra");
    b.project("x1", "same", null); b.project("x2", "same", null);
    b.project("mother", "Sito", "/w/sito"); b.project("child", "Nuvola", "/w/nuvola");
    b.db.run("UPDATE projects SET parent_id = 'mother' WHERE id = 'child'");
    b.task("q1", { project_id: "px" }); b.task("v1", { project_id: "virtual" });
    b.task("a1", { project_id: "x1" }); b.task("b1", { project_id: "x2" });
    b.task("c1", { project_id: projectIdForPath("/w/nuvola") });
    b.task("n1", { project_id: "/Users/x/workspace/topics-app" }); b.task("n2", { project_id: "quadra-lh40qh" });
    b.task("n3", { project_id: "405fbb0d-6fdd-4874-b52d-ce96180f9e2a" });
    await b.tree();
  });

  test("milestones, signals, duplicates and sources", async () => {
    let b = bench();
    let a = b.area();
    let m = b.milestone(a);
    b.task("t1", { status: "done" }); planService.linkTask(b.db, "t1", m);
    await b.tree();
    const m2 = b.milestone(a);
    b.task("t2"); planService.linkTask(b.db, "t2", m); planService.linkTask(b.db, "t2", m2);
    await b.tree();
    planService.deleteArea(b.db, a);
    await b.tree();

    b = bench();
    b.task("re", { delivery_commit: "abc123" });
    b.task("a", { text: "Fix the login redirect loop on expired sessions", created_at: iso(3) });
    b.task("b", { text: "Fix the login redirect loop on expired sessions", created_at: iso(2) });
    b.task("t1", { delivery_branch: "feat/x" });
    planService.addSource(b.db, { taskId: "t1", kind: "pr", label: "PR 12", url: "https://x/12" });
    await b.tree();

    const base = { status: "todo", assigned_topic_id: "x" as string | null, delivery_commit: null as string | null, landing_state: null as string | null, updated_at: iso(1) };
    const signals: Array<[Record<string, unknown>, string | null]> = [
      [{ delivery_commit: "c" }, null], [{ status: "backlog", landing_state: "landed" }, null], [{ delivery_commit: "c", status: "done" }, null],
      [{ delivery_commit: "c", status: "review" }, null], [{ assigned_topic_id: null }, null], [{ assigned_topic_id: null }, "Anna"],
      [{ updated_at: iso(8) }, null], [{ updated_at: iso(6) }, null],
    ];
    for (const [patch, owner] of signals) {
      const task = { ...base, ...patch };
      await same("signals", { task, owner, now: T0 }, planService.cardSignals(task as never, owner, T0));
    }
    const list = [{ status: "done" }, { status: "todo" }, { status: "todo" }];
    await same("countCards", { cards: list }, planService.countCards(list));
    const card = (status: string, stage: string | null = null) => ({ status, stage, dispatchState: null, signals: [] });
    for (const cards of [[card("review", "ci")], [card("review"), card("review", "ci")], [card("review"), card("todo")], []]) {
      await same("activity", { cards }, planService.activityOf(cards as never), planPorts(b.db));
    }
  });

  test("what waits for the person, activity, grouping parents", async () => {
    let b = bench();
    b.task("rev", { project_id: "pa-review", status: "review" });
    b.task("ci", { project_id: "pb-ci", status: "review" }); b.set("ci", { stage: "ci" });
    b.task("ask", { project_id: "pc-question", status: "in_progress" }); b.comment("ask", "Prima:\n```question\nPostgres o SQLite?\n- Postgres\n- SQLite\n```");
    b.task("answered", { project_id: "pd-answered" }); b.comment("answered", "```question\nVa bene?\n- sì\n```"); b.comment("answered", "sì", "user");
    b.task("human", { project_id: "pe-human", status: "in_progress" }); b.set("human", { human_ask: "Ti piace il colore?" });
    b.task("closed", { project_id: "pf-closed", status: "done" }); b.comment("closed", "```question\nE questa?\n```");
    b.task("waits", { project_id: "pw-waits", status: "backlog" }); b.set("waits", { description: "Piano.\naspetta: dora — completo?" });
    b.task("failed", { project_id: "px-failed", status: "backlog" }); b.set("failed", { dispatch_state: "failed", dispatch_error: "CLI exited 1" });
    b.task("blocked", { project_id: "px-blocked", status: "backlog" }); b.set("blocked", { dispatch_state: "blocked", dispatch_error: "no worktree" });
    b.task("waited", { project_id: "pz-waited", status: "backlog" }); b.set("waited", { dispatch_state: "waited_out" });
    await b.tree();
    await b.tree(["Dora"]);

    b = bench();
    const a = b.area();
    const m1 = b.milestone(a), m2 = b.milestone(a);
    b.task("w1", { status: "in_progress" }); b.task("w2", { status: "in_progress" }); b.task("t1");
    b.set("w1", { dispatch_state: "working" }); b.set("w2", { dispatch_state: "starting" });
    b.task("r1", { status: "review" }); b.task("old", { updated_at: iso(30) });
    planService.linkTask(b.db, "w1", m1); planService.linkTask(b.db, "t1", m1); planService.linkTask(b.db, "r1", m2);
    b.task("q1", { project_id: "p2", updated_at: iso(30) });
    await b.tree();

    b = bench();
    b.task("box", { status: "backlog" }); b.task("k1"); b.task("k2"); b.task("solo"); b.task("idle", { status: "in_progress" });
    b.set("k1", { parent_task_id: "box" }); b.set("k2", { parent_task_id: "box" });
    await b.tree();
    b.set("box", { dispatch_attempts: 1 });
    await b.tree();
    b.set("box", { status: "done" });
    await b.tree();

    b = bench();
    const area = b.area();
    const m = b.milestone(area), other = b.milestone(area);
    b.task("mom", { status: "backlog" });
    for (const k of ["k1", "k2", "k3"]) { b.task(k); b.set(k, { parent_task_id: "mom" }); }
    planService.linkTask(b.db, "k1", m); planService.linkTask(b.db, "k2", m); planService.linkTask(b.db, "k3", other);
    await b.tree();
  });

  test("names, the picker's label-only, the registry read", async () => {
    const ports: Ports = { projectIdForPath: (p) => projectIdForPath(p) };
    const cases: Array<[any[], string[]]> = [
      [[{ id: "row1", name: "Zeta rinominato", path: "/x/alfa" }], ["/x/alfa", "/x/beta"]],
      [[{ id: "x1", name: "n", path: null }, { id: "x2", name: "n", path: null }], []],
      [[], ["/a/app", "/b/app"]],
      [[{ id: "r", name: "Uno", path: "/x/uno/" }, { id: "old", name: "Uno", path: "/y/uno", archived: 1 }], ["/x/uno"]],
      [[{ id: "rowh", name: "Nascosto", path: "/x/.nascosta/h" }, { id: "rowb", name: "Alfa", path: "/x/cartella-b" }], ["/x/cartella-a", "/x/cartella-b"]],
    ];
    for (const [registered, dirs] of cases) {
      await same("projectNames", { registered, dirs }, { entries: [...displayName.buildProjectNames(registered, dirs)], picker: displayName.listPickerProjects(registered, dirs) }, ports);
    }
    for (const [path, name] of [["/x/Projects/cartella", "Nome vero"], ["/x/Projects/cartella/", "  "], ["/x/Projects/cartella", null]]) {
      await same("displayName", { path, name }, displayName.projectDisplayName(path, name));
    }
    for (const [i, ddl] of [null, "CREATE TABLE projects (id TEXT, name TEXT, path TEXT)"].entries()) {
      const file = join(root, `registry-${i}.db`);
      const db = new Database(file);
      if (ddl) { db.run(ddl); db.run("INSERT INTO projects VALUES ('a', 'A', '/x/a')"); }
      else db.run("CREATE TABLE unrelated (x)");
      await same("registered", { db: file }, displayName.loadRegisteredProjects(db));
      db.close();
    }
  });

  test("family backfill over a real linked worktree", async () => {
    const base = join(root, "git-family");
    const main = join(base, "shopcms"), worktree = join(base, "wt", "shopcms", "moduli"), sibling = join(base, "acme-site");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    for (const dir of [main, sibling]) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "a.txt"), "a");
      git(dir, "add", ".");
      git(dir, "commit", "-q", "-m", "init");
    }
    mkdirSync(join(base, "wt", "shopcms"), { recursive: true });
    git(main, "worktree", "add", "-q", "-b", "moduli", worktree);
    const make = () => {
      const db = new Database(":memory:");
      db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL, color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
      db.run(readFileSync(join(import.meta.dir, "../../server/db/migrations/20261124110000-projects-parent-merge.sql"), "utf8"));
      const add = db.query("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?,?,?,?,'t','t')");
      add.run("p-main", "shopcms", "shopcms", main);
      add.run("p-wt", "moduli", "shopcms-moduli", worktree);
      add.run("p-site", "acme-site", "acme-site", sibling);
      return db;
    };
    const worktreeRoot = join(base, "root");
    const gone = "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p-gone', 'gone', 'gone', '" + join(worktreeRoot, "shopcms", "vanished") + "', 't', 't')";
    const scenarios: Array<{ before?: string; apply?: boolean; rounds?: string[] }> = [
      { rounds: [""] },
      { rounds: ["", "UPDATE projects SET parent_id = NULL, merge_mode = 'separa' WHERE id = 'p-wt'"] },
      { apply: false },
      { before: gone },
      { before: "DELETE FROM projects WHERE id = 'p-main'" },
    ];
    for (const { before, apply = true, rounds = [] } of scenarios) {
      const bunDb = make(), rustDb = make();
      const lookup = {
        worktreeRoot,
        worktreeOwner: (p: string) => (rustDb.query("SELECT 1 FROM sqlite_master WHERE name = 'worktrees'").get() ? ((rustDb.query("SELECT project_id FROM worktrees WHERE abs_path = ?").get(p) as { project_id: string } | null)?.project_id ?? null) : null),
      };
      const ports: Ports = {
        familyRows: () => loadFamilyRows(rustDb),
        slugs: () => Object.fromEntries((rustDb.query("SELECT id, slug FROM projects").all() as any[]).map((r) => [r.id, r.slug])),
        projectsInsideWorktrees: (rows) => projectsInsideWorktrees(rows, lookup),
        canonicalProjectFor: (path, rows) => canonicalProjectFor(path, rows, lookup),
        refusesParent: (family, child, parent) => refuseParent(family, child, parent) !== null,
        setParent: (child, parent) => void rustDb.query("UPDATE projects SET parent_id = ?, merge_mode = 'accorpa' WHERE id = ? AND parent_id IS NULL AND merge_mode <> 'separa'").run(parent, child),
      };
      const dump = (db: Database) => db.query("SELECT id, parent_id, merge_mode FROM projects ORDER BY id").all();
      const round = async () => {
        await same("backfill", { apply }, backfillProjectParents(bunDb, { apply, worktreeRoot }), ports);
        expect(dump(rustDb)).toEqual(dump(bunDb));
      };
      if (before) for (const db of [bunDb, rustDb]) db.run(before);
      await round();
      for (const change of rounds) {
        if (change) for (const db of [bunDb, rustDb]) db.run(change);
        await round();
      }
    }
  });

  test("known directories: markers, broad roots, raw inputs, siblings", async () => {
    const base = join(root, "known2");
    const workspace = join(base, "app-data", "workspace");
    const home = join(base, "home"), project = join(home, "Projects", "app"), real = join(base, "vero");
    for (const d of [join(workspace, "dashboard"), join(workspace, "husk"), join(workspace, "new"), project, real]) mkdirSync(d, { recursive: true });
    writeFileSync(join(workspace, "dashboard", "package.json"), "{}");
    symlinkSync(real, join(base, "link"));
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      const round = async () => {
        const topics = [home, join(base, "link"), join(base, "sparita"), project, project];
        const terminals = [home, "/", base, project];
        const ui = [JSON.stringify({ id: `project:${encodeURIComponent(home)}` })];
        const inputs = new Set<string>();
        const dirs = knownProjectDirs({
          db: { query: (sql: string) => ({ all: () => (sql.includes("terminal") ? terminals.map((cwd) => ({ cwd })) : ui.map((value) => ({ value }))) }) },
          loadTopics: () => ({ topics: {} }), topicProjectPaths: () => topics, worktreeStore: { list: () => [] }, workspaceDir: workspace,
        }, inputs);
        for (const probe of [join(home, ".ssh", "known_hosts"), join(project, "src", "a.ts"), join(base, "link")]) {
          await same("knownDirs", { probe }, { dirs: [...dirs], inputs: [...inputs], inside: isInsideKnownProject(probe, dirs) }, {
            projectStorePaths: () => [], topicPaths: () => topics, worktreePaths: () => [], terminalCwds: () => terminals, uiStateValues: () => ui,
            workspaceProjects: () => scanWorkspaceProjects(workspace), homeDir: () => homeDir(), isBroadCwd: (d, h) => isBroadCwd(d, h),
          });
        }
      };
      await round();
      writeFileSync(join(workspace, "new", "CLAUDE.md"), "# new");
      await round();
    } finally {
      process.env.HOME = previous;
    }
    const allowed = ["/Users/me/proj"];
    for (const probe of ["/Users/me/proj", "/Users/me/proj/src/a.ts", "/Users/me/proj-segreto", "/Users/me", "/Users/me/proj/", "/Users/me/proj/..cache"]) {
      await same("inside", { probe, allowed }, isInsideKnownProject(probe, new Set(allowed)));
    }
    for (const value of ['{"panes":["project:/home/me/proj","project:%2Fhome%2Fme%2Fp2"]}', '{"panes":["project:C:\\\\Users\\\\me\\\\proj","project:C%3A%5CUsers%5Cme%5Cp2"]}']) {
      await same("tokens", { value }, projectPathTokensIn(value));
    }
  });
});

describe("cases of the Bun tests: the route table and the view", () => {
  test("a router that answers with an error stops the walk", async () => {
    const table = [null, { answer: null }, { answer: "boom" }, { answer: "after" }];
    await same("dispatchRoutes", { table }, "boom");
  });

  test("the fixtures of the MCP views, and text that stays text", async () => {
    const spec = (input: unknown) => {
      const r = normalizeViewSpec(input as never);
      if (!r.ok) throw new Error(r.errors.join("; "));
      return r.spec;
    };
    const evil = '<img src=x onerror="alert(1)">';
    const specs = [trainsTable(), doorToDoorTimeline(), staysCompare("/i"), { view: "table", title: evil, verdict: evil, columns: [evil, "n"], rows: [{ cells: [evil, 1], note: evil }], footnote: evil }].map(spec) as any[];
    for (const s of specs) {
      for (const language of ["it", "en"] as const) {
        const fragment = view.renderViewFragment(s, { language, imageUrl: (src) => `/img/${src}` });
        await same("view", { spec: s, language }, [fragment, view.documentOf(s.title, language, fragment), view.renderViewAppShell(language), view.viewResourceUri("x")], viewPorts);
      }
    }
  });
});
