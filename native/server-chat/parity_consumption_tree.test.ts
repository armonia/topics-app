/**
 * The consumption tree of the Rust server against Bun's, row for row, on the
 * scenarios of `server/services/consumption-tree*.test.ts`: the same tables and
 * sources in, the same JSON answer out. @covers USAGE-37
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createConsumptionTree, type TreeTable } from "../../server/services/consumption-tree";
import { createSessionConsumption } from "../../server/services/session-consumption";

const DRIVER = process.env.TOPICS_CHAT_DRIVER ?? join(import.meta.dir, "target/release/driver");
if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-chat/Cargo.toml`);
const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
let buffered = "";
let waiting: ((line: string) => void) | null = null;
child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
  buffered += chunk;
  const end = buffered.indexOf("\n");
  if (end >= 0) { waiting?.(buffered.slice(0, end)); buffered = buffered.slice(end + 1); }
});
afterAll(() => void child.stdin!.end());

async function rust(args: unknown): Promise<unknown> {
  const line = await new Promise<string>((done) => {
    waiting = done;
    child.stdin!.write(`${JSON.stringify({ op: "consumption_tree", args })}\n`);
  });
  const reply = JSON.parse(line) as { ok?: unknown };
  if (!("ok" in reply)) throw new Error(`driver refused: ${line}`);
  return reply.ok;
}

type Proc = [pid: number, ppid: number, cpuSeconds: number, memMB: number, command: string];
type Scenario = Record<string, any> & { tables: any[]; reads: (string | null)[] };

/** Two readings 10 s apart on a 4-core machine: 40 core-seconds, `busy` of them spent. */
function tables(before: Proc[], after: Proc[], busy = 20, children?: [[number, number][], [number, number][]]) {
  const table = (at: number, procs: Proc[], ticks: { busy: number; total: number }, childSeconds: [number, number][] | null) => ({
    at, ticks, childSeconds, cores: 4, roots: [{ id: "server", pid: 100 }],
    rows: procs.map(([pid, ppid, cpuSeconds, memMB, command]) => ({ pid, ppid, cpuSeconds, memKB: memMB * 1024, command })),
  });
  return [
    table(1_000_000, before, { busy: 0, total: 0 }, children?.[0] ?? null),
    table(1_010_000, after, { busy: busy * 100, total: 4000 }, children?.[1] ?? null),
  ];
}

async function bun(s: Scenario): Promise<unknown> {
  const list = (key: string) => () => s[key] ?? [];
  const consumption = createSessionConsumption({
    now: () => s.now, table: async () => null,
    tasks: list("tasks"), terminals: list("terminals"), cliPids: list("cliPids"), nativeCommands: list("nativeCommands"),
    scriptOwners: list("scriptOwners"), unownedScripts: list("unownedScripts"), usageOf: () => null, turnStartedAt: () => null,
    topicsBySessionKey: (keys) => new Map(keys.flatMap((k) => (s.topics?.[k] ? [[k, s.topics[k]] as const] : []))),
    projectName: (src) => (src.boardId ? s.boardNames?.[src.boardId] ?? null : src.path ? src.path.split("/").pop()! : null),
    remoteMachineName: (id) => (id ? `machine ${id}` : null),
    subagents: list("subagents"), serverJobs: list("jobs"), cardById: (id) => s.cards?.[id] ?? null,
  });
  let i = 0;
  const service = createConsumptionTree({
    consumption,
    table: async () => {
      const t = s.tables[Math.min(i++, s.tables.length - 1)];
      return { ...t, childSeconds: t.childSeconds ? new Map(t.childSeconds) : null } as TreeTable;
    },
    memoryUsedMB: async () => s.memoryMB ?? null,
    startedAt: (pid) => s.startedAt?.[pid] ?? null,
    quota: () => s.quota ?? {}, queuedCommands: () => s.queuedCommands ?? [], queuedCards: () => s.queuedCards ?? [],
    isCloud: (m) => (s.cloud ?? []).includes(m),
    endedJobs: list("ended"), projectOfPid: (pid) => s.projectOf?.[pid] ?? null,
    supervisedPids: async () => new Set<number>(s.supervised ?? []),
  });
  const out: unknown[] = [];
  for (const session of s.reads) out.push(await service.read(session));
  return JSON.parse(JSON.stringify(out));
}

const CHAT = "topic:cccccccc";
const OTHER = "topic:eeeeeeee";
const CHILD = "topic:dddddddd";
const SERVER: Proc = [100, 1, 0, 50, "bun server.ts"];
const CLI: Proc = [200, 100, 0, 200, "claude"];
const BROWSER: Proc = [900, 1, 0, 300, "/usr/bin/firefox"];
const flat = {
  now: 2_000_000, memoryMB: 1000, cloud: ["Claude"], quota: { "cccccccc-1": 3.5 },
  cliPids: [{ sessionKey: CHAT, pid: 200 }], nativeCommands: [{ sessionKey: CHAT, pid: 999_999 }],
  topics: { [CHAT]: { id: "cccccccc-1", name: "Support", projectPath: "/work/site", model: null, icon: "Discord" } },
};
const two = (tableList: any[], extra: Record<string, any> = {}): Scenario => ({ ...flat, tables: tableList, reads: [null, null], ...extra });
const SAME: Proc[] = [SERVER, CLI, [201, 200, 0, 5, "bun test"]];
const INIT: Proc = [1, 0, 0, 1, "/sbin/init"];
const ADOPTER: Proc = [50, 1, 0, 1, "systemd --user"];
const server: Proc = [100, 50, 0, 50, "bun server.ts"];
const SECRET: Proc = [201, 200, 1, 10, "deploy --token abc123 --api-key=k9 REGION_KEY=zz9 postgres://app:pw1@db/x curl -u me:pw2 -H 'X-Api-Key: pw3'"];
const many = (n: number, from: number, ppid: number, name: (i: number) => string): Proc[] =>
  Array.from({ length: n }, (_, i) => [from + i, ppid, (i % 7) / 10, 10 + i, name(i)]);
const job = (pid: number, owner: object, cpuSeconds: number | null, reaper = 100) => ({ pid, owner, reaper, cpuSeconds, startedAt: 1_001_000, at: 1_005_000 });
const card = (id: string, text: string) => ({ id, text, projectId: "p", model: null, machineId: null, assignedTopicId: null, inProgressAt: null, updatedAt: null, agentTokens: 0, awaitingAnswer: false, from: null });

const SCENARIOS: Record<string, Scenario> = {
  "branches and unattributed make the total": two(tables([SERVER, CLI, BROWSER], [SERVER, [200, 100, 2, 200, "claude"], [201, 200, 8, 100, "bash -c bun test"], [900, 1, 6, 300, "/usr/bin/firefox"]])),
  "ended process billed to its reaper": two(tables([SERVER, CLI, [202, 200, 3, 10, "tsc"]], [SERVER, CLI], 2, [[[200, 0], [202, 0]], [[200, 5]]])),
  "sub-agents, one of them elsewhere": two(tables([SERVER, CLI], [SERVER, CLI, [300, 100, 4, 40, "bash -c make"]]), {
    nativeCommands: [{ sessionKey: CHILD, pid: 300 }],
    subagents: [{ key: CHILD, parentKey: CHAT, name: "reviewer", startedAt: 5, machine: null }, { key: "far", parentKey: CHAT, name: "builder", startedAt: 6, machine: "Claude" }],
  }),
  "sub-agent elsewhere still running here": two(tables([SERVER, CLI], [SERVER, CLI, [300, 100, 4, 40, "git bundle create"]]), {
    nativeCommands: [{ sessionKey: CHILD, pid: 300 }], subagents: [{ key: CHILD, parentKey: CHAT, name: "builder", startedAt: 5, machine: "Claude" }],
  }),
  "no reading of ended processes": two(tables([SERVER, CLI], [SERVER, CLI])),
  "queued command, queued card, one branch": two(tables(SAME, SAME, 0), {
    queuedCommands: [{ pid: 201, position: 2 }], queuedCards: [{ id: "k1", title: "Waiting card", project: "Site", boardId: "b", position: 1, code: "memory" }],
    reads: [null, CHAT, null, "nobody"],
  }),
  "rows never past the total": two(tables([SERVER, CLI, BROWSER], [SERVER, [200, 100, 18, 200, "claude"], [900, 1, 12, 300, "/usr/bin/firefox"]])),
  "orphan reaped by an adopter": two(tables([INIT, ADOPTER, server, CLI, [400, 200, 0, 1, "bash"], [401, 400, 30, 10, "tsc"]], [INIT, ADOPTER, server, CLI], 2,
    [[[1, 0], [50, 0], [100, 0], [200, 0], [400, 0], [401, 0]], [[1, 0], [50, 31], [100, 0], [200, 0]]])),
  "ends while the table is read": two(tables([SERVER, CLI, [202, 200, 3, 10, "tsc"]], [SERVER, CLI, [202, 200, 5, 10, "tsc"]], 2, [[[200, 0], [202, 0]], [[200, 5]]])),
  "secrets masked": two(tables([SERVER, CLI, SECRET], [SERVER, CLI, SECRET])),
  "finished chat command in the turn host": two(tables([SERVER, [400, 100, 0, 5, "turn-host"]], [SERVER, [400, 100, 0, 5, "turn-host"]], 20, [[[400, 0]], [[400, 8]]]), {
    cliPids: [], nativeCommands: [], ended: [job(401, { kind: "chat", sessionKey: CHAT }, null, 400)],
  }),
  "review check under its card, measured": two(tables([SERVER], [SERVER], 20, [[[100, 0]], [[100, 6]]]), {
    cliPids: [], nativeCommands: [], cards: { k1: card("k1", "Fix the login") }, ended: [job(777, { kind: "card", taskId: "k1" }, 6)],
  }),
  "shared engine sliced between chats": two(tables([SERVER, [301, 100, 0, 1, "bash -c make"]], [[100, 1, 4, 50, "bun server.ts"], [301, 100, 8, 1, "bash -c make"]]), {
    cliPids: [], nativeCommands: [{ sessionKey: CHAT, pid: 999_998 }, { sessionKey: OTHER, pid: 999_999 }],
  }),
  "detached, supervised, app and unowned": two(tables(
    [SERVER, [501, 1, 0, 1, "node site/server.js"], [502, 501, 0, 1, "node site/worker.js"], [503, 1, 0, 1, "sleep 30"], [600, 1, 0, 80, "/Applications/Topics.app/Contents/MacOS/Topics"], [700, 100, 0, 20, "vite"]],
    [SERVER, [501, 1, 4, 1, "node site/server.js"], [502, 501, 4, 1, "node site/worker.js"], [503, 1, 4, 1, "sleep 30"], [600, 1, 1, 80, "/Applications/Topics.app/Contents/MacOS/Topics"], [700, 100, 2, 20, "vite"]],
  ), { projectOf: { 501: "Site", 503: "Site" }, supervised: [501], unownedScripts: [700], startedAt: { 501: 900_000 } }),
  "automations, running and orphaned": two(tables([SERVER, [302, 100, 0, 1, "node send.js"]], [SERVER, [302, 100, 4, 1, "node send.js"]], 20, [[[100, 0]], [[100, 3]]]), {
    jobs: [{ pid: 302, owner: { kind: "automation", name: "scheduled delivery" } }],
    ended: [job(303, { kind: "automation", name: "hook turn-end" }, 1), job(304, { kind: "card", taskId: "gone" }, 2)],
  }),
  "idle chat, terminal and folded lists": two(tables(
    [SERVER, CLI, [800, 100, 0, 30, "zsh"], ...many(20, 3000, 200, (i) => `worker-${i}`), ...many(25, 5000, 1, (i) => `/bin/prog${i}`)],
    [SERVER, CLI, [800, 100, 0, 30, "zsh"], ...many(20, 3000, 200, (i) => `worker-${i}`), ...many(25, 5000, 1, (i) => `/bin/prog${i}`)].map(
      ([pid, ppid, s, m, c]): Proc => [pid, ppid, pid >= 3000 ? s * 2 : s, m, c]),
  ), {
    nativeCommands: [], terminals: [{ id: "t1", name: "shell", topicId: null, parentSessionKey: null, createdAt: "2026-12-25T10:00:00.000Z", busy: false, pid: 800 }],
  }),
};

describe("the consumption tree: Rust gives the rows Bun gives", () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      const expected = await bun(scenario);
      expect(await rust(scenario)).toEqual(expected);
    });
  }
});
