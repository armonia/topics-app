/**
 * THE MACHINE AS A TREE: the pure half of `services/consumption-tree.ts`.
 *
 * It takes one computation of the consumption (`session-consumption.ts`, on a
 * table whose CPU was measured over one window) and nests it:
 * machine -> Topics and the rest -> project -> session -> sub-agent -> command
 * -> process. Every level under the root is the sum of its children; what no
 * process accounts for is a row of its own, never spread over the others.
 */
import { channelKindOfIcon } from "../../shared/channel-origin";
import type {
  ConsumptionNode, ConsumptionNodeKind, ConsumptionNodeState, ConsumptionQueueReason,
} from "../../shared/consumption-tree";
import type { SessionConsumption } from "../../shared/session-consumption";
import type { ConsumptionReading } from "../services/session-consumption";
import { programOf, type AttrRow } from "./session-attribution";

/** Longest list of processes under a command, and of programs outside Topics. */
const MAX_PROCESSES = 12;
const MAX_PROGRAMS = 15;
const MAX_TITLE = 140;
/** A process or command below this share of one core is waiting, not working. */
const BUSY_CORE_PCT = 1;
const APP_BUNDLE = /\/Topics[^/]*\.app\/Contents\//;

export interface QueuedCommand { pid: number; position: number }
export interface QueuedCardRow {
  id: string; title: string; project: string | null; boardId: string; position: number;
  code: "memory" | "node";
}

export interface TreeInput {
  reading: ConsumptionReading;
  /** The table the reading was computed on: `cpu` in % of one core, null = not measured. */
  rows: readonly AttrRow[];
  cores: number;
  /** CPU of ended processes by the live pid that reaped them, % of one core. */
  reaped: ReadonlyMap<number, number>;
  /** False when the table could not say what ended processes used: the residue is then not explained. */
  reapedMeasured: boolean;
  /** CPU of commands that have ended, % of one core, by the key that ran them (`lib/server-jobs.ts`). */
  finished: ReadonlyMap<string, number>;
  /** The project whose folder a pid runs in, or null. Asked for detached processes only. */
  projectOfPid?: (pid: number) => string | null;
  /** Pids the system's service manager keeps running: services, never work left behind. */
  supervised?: ReadonlySet<number>;
  /** The machine's own total: CPU % and used memory. */
  totalCpuPct: number | null;
  totalMemMB: number | null;
  startedAt: (pid: number) => number | null;
  responsibleOf?: (pid: number) => number | null;
  /** Chat points of the weekly quota over 24 h, by topic id. */
  quota: Readonly<Record<string, number>>;
  queuedCommands: readonly QueuedCommand[];
  queuedCards: readonly QueuedCardRow[];
  isCloud: (machine: string) => boolean;
  redact: (text: string) => string;
}

type Extra = Partial<Omit<ConsumptionNode, "id" | "kind">>;

const node = (id: string, kind: ConsumptionNodeKind, extra: Extra = {}): ConsumptionNode => ({
  id, kind, title: null, cpuPct: null, memMB: null, startedAt: null, state: null, reason: null,
  quotaPct: null, elsewhere: null, count: null, open: null, children: [], ...extra,
});

const sum = (values: Array<number | null>): number | null =>
  values.reduce<number | null>((acc, v) => (v === null ? acc : (acc ?? 0) + v), null);
const weight = (n: ConsumptionNode) => (n.cpuPct ?? 0) * 1e9 + (n.memMB ?? 0);
const byWeight = (a: ConsumptionNode, b: ConsumptionNode) => weight(b) - weight(a) || a.id.localeCompare(b.id);

const STATE_RANK: ConsumptionNodeState[] = ["working", "queued", "waiting", "idle"];

/** A parent is its children: sums what runs here, and takes the earliest start and the busiest state. */
function group(id: string, kind: ConsumptionNodeKind, children: ConsumptionNode[], extra: Extra = {}): ConsumptionNode {
  const here = children.filter((c) => c.elsewhere === null);
  const starts = children.flatMap((c) => (c.startedAt === null ? [] : [c.startedAt]));
  const states = children.flatMap((c) => (c.state === null ? [] : [c.state]));
  const state = STATE_RANK.find((s) => states.includes(s)) ?? null;
  return node(id, kind, {
    cpuPct: sum(here.map((c) => c.cpuPct)), memMB: sum(here.map((c) => c.memMB)),
    startedAt: starts.length ? Math.min(...starts) : null, state,
    reason: state === "queued" ? children.find((c) => c.reason)?.reason ?? null : null,
    ...extra,
    children: [...children].sort(byWeight),
  });
}

/** Keeps the heaviest `max` rows and folds the others into one, so the parent's sum does not change. */
function fold(id: string, rows: ConsumptionNode[], max: number): ConsumptionNode[] {
  const sorted = [...rows].sort(byWeight);
  if (sorted.length <= max + 1) return sorted;
  const rest = sorted.slice(max);
  return [...sorted.slice(0, max), node(`${id}:more`, "more", {
    cpuPct: sum(rest.map((r) => r.cpuPct)), memMB: sum(rest.map((r) => r.memMB)),
    count: rest.reduce((s, r) => s + (r.count ?? 1), 0),
  })];
}

export function buildConsumptionTree(input: TreeInput): { root: ConsumptionNode; overPct: number | null } {
  const { reading, cores } = input;
  const { attribution, answer, heads } = reading;
  const byPid = new Map(input.rows.map((r) => [r.pid, r]));
  const owners = attribution?.owners ?? new Map();
  const share = (coreCpu: number | null) => (coreCpu === null ? null : coreCpu / cores);
  const mb = (kb: number) => kb / 1024;

  const queuedUnder = new Map<number, ConsumptionQueueReason>();
  for (const q of input.queuedCommands) {
    // The waiter and everything above it up to its head: the command row and its session read as queued.
    for (let pid: number | undefined = q.pid, i = 0; pid !== undefined && i < 64; pid = byPid.get(pid)?.ppid, i++) {
      if (!byPid.has(pid)) break;
      queuedUnder.set(pid, { code: "check-slot", position: q.position });
    }
  }

  const stateOf = (pid: number, coreCpu: number | null): Pick<ConsumptionNode, "state" | "reason"> => {
    const reason = queuedUnder.get(pid) ?? null;
    if (reason) return { state: "queued", reason };
    return { state: coreCpu === null ? null : coreCpu >= BUSY_CORE_PCT ? "working" : "waiting", reason: null };
  };

  const processNode = (r: AttrRow) => node(`pid:${r.pid}`, "process", {
    title: programOf(r.command), cpuPct: share(r.cpu), memMB: mb(r.memKB),
    startedAt: input.startedAt(r.pid), ...stateOf(r.pid, r.cpu),
  });
  const endedNode = (id: string, pids: readonly number[]): ConsumptionNode[] => {
    const cpu = sum(pids.map((pid) => input.reaped.get(pid) ?? null));
    return cpu === null || cpu === 0 ? [] : [node(`${id}:ended`, "ended", { cpuPct: cpu / cores })];
  };
  const commandNode = (rootPid: number, rows: AttrRow[]) => {
    const top = byPid.get(rootPid)!;
    const id = `cmd:${rootPid}`;
    const title = input.redact(top.command).slice(0, MAX_TITLE);
    return group(id, "command", [...fold(id, rows.map(processNode), MAX_PROCESSES), ...endedNode(id, rows.map((r) => r.pid))], {
      title, ...stateOf(rootPid, sum(rows.map((r) => r.cpu))),
    });
  };

  /** The processes one key registered, as commands; an agent's own process stays a row beside them. */
  const commandsOf = (idPrefix: string, pids: number[]): ConsumptionNode[] => {
    const mine = new Set(pids);
    const kids = new Map<number, number[]>();
    const tops: number[] = [];
    for (const pid of pids) {
      const ppid = byPid.get(pid)!.ppid;
      if (mine.has(ppid)) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]); else tops.push(pid);
    }
    const withDescendants = (from: number): AttrRow[] => {
      const out: AttrRow[] = [];
      const stack = [from];
      const seen = new Set<number>();
      while (stack.length) {
        const pid = stack.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        out.push(byPid.get(pid)!);
        stack.push(...(kids.get(pid) ?? []));
      }
      return out;
    };
    return tops.flatMap((top) => {
      if (heads.get(top)?.kind !== "agent") return [commandNode(top, withDescendants(top))];
      return [processNode(byPid.get(top)!), ...endedNode(`${idPrefix}:agent:${top}`, [top]), ...(kids.get(top) ?? []).map((c) => commandNode(c, withDescendants(c)))];
    });
  };

  // Which pids each registering key holds, per unit: the sub-agents are told apart here.
  const pidsOfKey = new Map<string, Map<string, number[]>>();
  for (const [pid, owner] of owners) {
    if (owner.kind !== "unit") continue;
    const key = heads.get(owner.head)?.key ?? owner.unit;
    const keys = pidsOfKey.get(owner.unit) ?? new Map<string, number[]>();
    keys.set(key, [...(keys.get(key) ?? []), pid]);
    pidsOfKey.set(owner.unit, keys);
  }
  const placed = new Set<string>();
  const finishedNode = (key: string): ConsumptionNode[] => {
    const cpu = input.finished.get(key);
    if (!cpu) return [];
    placed.add(key);
    return [node(`${key}:finished`, "ended", { cpuPct: cpu / cores })];
  };
  const subByKey = new Map(reading.subagents.map((s) => [s.key, s]));
  const childrenOfKey = new Map<string, string[]>();
  for (const s of reading.subagents) childrenOfKey.set(s.parentKey, [...(childrenOfKey.get(s.parentKey) ?? []), s.key]);

  /** The key a sub-agent hangs from inside a unit: itself or the topmost one that is not a sub-agent. */
  const rootKeyOf = (key: string): string => {
    let k = key;
    for (let i = 0; i < 8 && subByKey.has(k); i++) k = subByKey.get(k)!.parentKey;
    return k;
  };

  const subagentNode = (key: string, keys: Map<string, number[]>, depth: number): ConsumptionNode => {
    const s = subByKey.get(key)!;
    const pids = keys.get(key) ?? [];
    const nested = depth < 4 ? (childrenOfKey.get(key) ?? []).map((k) => subagentNode(k, keys, depth + 1)) : [];
    const id = `sub:${key}`;
    const elsewhere = s.machine === null ? null : input.isCloud(s.machine) ? "cloud" as const : "pc" as const;
    const built = group(id, "subagent", [...commandsOf(id, pids), ...finishedNode(key), ...nested], { title: s.name, open: { sessionKey: key } });
    // Marked as away only when nothing of it runs here: what does is part of this machine's sums.
    if (built.children.every((c) => c.elsewhere !== null)) built.elsewhere = elsewhere;
    if (built.state === null) built.state = "working";
    built.startedAt = s.startedAt ?? built.startedAt;
    return built;
  };

  const unitNodes = (unit: string): ConsumptionNode[] => {
    const keys = pidsOfKey.get(unit) ?? new Map<string, number[]>();
    const ran = [...input.finished.keys()].filter((key) => reading.unitOf(key) === unit);
    const own = [...new Set([...keys.keys(), ...ran])].flatMap((key) =>
      (subByKey.has(key) ? [] : [...commandsOf(unit, keys.get(key) ?? []), ...finishedNode(key)]));
    // Its sub-agents, with processes or without (a native one runs inside the server).
    const spawners = new Set([unit, reading.cardChats.get(unit) ?? unit, ...keys.keys()].map(rootKeyOf));
    const subs = reading.subagents.filter((s) => !subByKey.has(s.parentKey) && spawners.has(s.parentKey));
    return [...own, ...subs.map((s) => subagentNode(s.key, keys, 0))];
  };

  // A session's slice is of the ENGINE alone: what the engine runs is a command of its own, not part of it.
  const engines = new Map<string, AttrRow>();
  for (const r of input.rows) {
    const owner = owners.get(r.pid);
    if (owner?.kind !== "root") continue;
    const above = owners.get(r.ppid);
    if (above?.kind !== "root" || above.id !== owner.id) engines.set(owner.id, r);
  }
  const shareNodes = (unit: string): ConsumptionNode[] => (attribution?.units.get(unit)?.shares ?? []).flatMap((s) => {
    const engine = engines.get(s.root);
    return engine ? [node(`${unit}:share:${s.root}`, "share", {
      title: s.root, cpuPct: share(engine.cpu === null ? null : engine.cpu / s.of), memMB: mb(engine.memKB / s.of), count: s.of,
    })] : [];
  });

  const projects = new Map<string, ConsumptionNode[]>();
  const addToProject = (project: string | null, n: ConsumptionNode) => {
    const k = project ?? "";
    projects.set(k, [...(projects.get(k) ?? []), n]);
  };

  const sessionNode = (s: SessionConsumption): ConsumptionNode => {
    const topicKey = s.key.startsWith("topic:") ? s.key : null;
    const chatKey = topicKey ?? reading.cardChats.get(s.key) ?? null;
    const topic = chatKey ? reading.topics.get(chatKey) : undefined;
    const remote = s.remote.map((r, i) => node(`${s.key}:remote:${i}`, "command", {
      title: input.redact(r.what).slice(0, MAX_TITLE), elsewhere: r.where && input.isCloud(r.where) ? "cloud" : "pc", startedAt: r.since,
      cpuPct: r.cpuPct, memMB: r.memMB, state: "working",
    }));
    const kind: ConsumptionNodeKind = s.kind === "chat" && channelKindOfIcon(topic?.icon) ? "channel" : s.kind;
    const built = group(s.key, kind, [...unitNodes(s.key), ...shareNodes(s.key), ...remote], {
      title: s.title,
      quotaPct: topic ? input.quota[topic.id] ?? null : null,
      elsewhere: null,
      open: {
        ...(s.cardId ? { cardId: s.cardId, ...(s.boardId ? { boardId: s.boardId } : {}) } : {}),
        ...(topic ? { topicId: topic.id } : {}),
        ...(chatKey ? { sessionKey: chatKey } : {}),
        ...(s.kind === "terminal" ? { terminalId: s.key.slice("terminal:".length) } : {}),
      },
    });
    // A session on another machine is marked; what it still holds here is in its children and counts.
    if (s.machine !== null && built.children.every((c) => c.elsewhere !== null)) built.elsewhere = input.isCloud(s.machine) ? "cloud" : "pc";
    built.startedAt = s.startedAt;
    const queued = built.children.find((c) => c.state === "queued");
    built.state = s.awaiting ? "waiting" : queued ? "queued" : "working";
    built.reason = built.state === "queued" ? queued!.reason : null;
    return built;
  };

  for (const s of answer.sessions) addToProject(s.project, sessionNode(s));
  for (const i of reading.idle) {
    const topic = i.topicKey ? reading.topics.get(i.topicKey) : undefined;
    const built = group(i.key, channelKindOfIcon(topic?.icon) ? "channel" : i.key.startsWith("terminal:") ? "terminal" : "chat", [...unitNodes(i.key), ...shareNodes(i.key)], {
      title: i.title, quotaPct: topic ? input.quota[topic.id] ?? null : null,
      open: { ...(topic ? { topicId: topic.id } : {}), ...(i.topicKey ? { sessionKey: i.topicKey } : {}) },
    });
    // No output and no turn, yet a command of its own may still be burning: the rows say which.
    built.state ??= "idle";
    if (built.state === "waiting") built.state = "idle";
    addToProject(i.project, built);
  }
  for (const c of input.queuedCards) {
    addToProject(c.project, node(`card:${c.id}`, "card", {
      title: c.title, state: "queued", reason: { code: c.code, position: c.position }, open: { cardId: c.id, boardId: c.boardId },
    }));
  }

  // Topics' own processes no session carries: a shared root nobody uses, a project script of nobody.
  const sharedRoots = new Set([...(attribution?.units.values() ?? [])].flatMap((u) => u.shares.map((s) => s.root)));
  const service: AttrRow[] = [];
  const serverPids: number[] = [];
  const underEngine: number[] = [];
  const outside: AttrRow[] = [];
  const app: AttrRow[] = [];
  for (const r of input.rows) {
    const owner = owners.get(r.pid);
    if (!owner) {
      const responsible = input.responsibleOf?.(r.pid);
      const bundled = APP_BUNDLE.test(r.command) || (!!responsible && APP_BUNDLE.test(byPid.get(responsible)?.command ?? ""));
      (bundled ? app : outside).push(r);
    } else if (owner.kind === "unowned") service.push(r);
    else if (owner.kind === "root") {
      if (engines.get(owner.id)?.pid !== r.pid) underEngine.push(r.pid);
      // A shared engine is already in the sessions' slices; what it reaped is not.
      else if (sharedRoots.has(owner.id)) serverPids.push(r.pid);
      else service.push(r);
    }
  }

  // Left detached (parent gone, no chat names them): at least their project, from the folder.
  // A service the system keeps running looks the same and is nobody's leftover: it has its own row.
  const detached = new Map<string, number[]>();
  const supervised = new Map<string, number[]>();
  const loose: AttrRow[] = [];
  const outsidePids = new Set(outside.map((r) => r.pid));
  const projectOfTop = new Map<number, string | null>();
  for (const r of outside) {
    let top = r;
    for (let i = 0; i < 64 && !input.supervised?.has(top.pid) && outsidePids.has(top.ppid) && top.ppid > 1; i++) top = byPid.get(top.ppid)!;
    let project = projectOfTop.get(top.pid);
    if (project === undefined) {
      const orphan = top.ppid === 1 && top.pid !== 1;
      project = orphan || input.supervised?.has(top.pid) ? input.projectOfPid?.(top.pid) ?? null : null;
      projectOfTop.set(top.pid, project);
    }
    if (project === null) loose.push(r);
    else {
      const into = input.supervised?.has(top.pid) ? supervised : detached;
      into.set(project, [...(into.get(project) ?? []), r.pid]);
    }
  }
  for (const [kind, byProject] of [["detached", detached], ["service", supervised]] as const) {
    for (const [name, pids] of byProject) {
      const id = `${kind}:${name}`;
      addToProject(name, group(id, kind, commandsOf(id, pids)));
    }
  }

  const topics: ConsumptionNode[] = [...projects].map(([name, sessions]) =>
    group(`project:${name}`, "project", sessions, { title: name || null }));
  // What an engine runs with no session registered for it: each tree is a command, never a slice.
  const engineCommands = commandsOf("service", underEngine);

  // What the server started for nobody's chat, running or just ended.
  const automationKeys = new Set([...pidsOfKey.keys(), ...input.finished.keys()].filter((k) => k.startsWith("automation:")));
  const automations = [...automationKeys].map((key) => {
    const pids = [...(pidsOfKey.get(key)?.values() ?? [])].flat();
    return group(key, "command", [...commandsOf(key, pids), ...finishedNode(key)], { title: key.slice("automation:".length) });
  });
  if (automations.length) topics.push(group("automations", "automations", automations));

  // A command that ended for a session with no row (a card gone since): still Topics', on the service row.
  const orphaned = sum([...input.finished].map(([key, cpu]) => (placed.has(key) ? null : cpu)));
  const serviceRows = [
    ...fold("service", [...service.map(processNode), ...engineCommands], MAX_PROCESSES),
    ...endedNode("service", [...service.map((r) => r.pid), ...serverPids]),
    ...(orphaned ? [node("service:finished", "ended", { cpuPct: orphaned / cores })] : []),
  ];
  if (serviceRows.length) topics.push(group("service", "service", serviceRows, { state: null }));
  if (app.length) topics.push(group("app", "app", [...fold("app", app.map(processNode), MAX_PROCESSES), ...endedNode("app", app.map((r) => r.pid))], { state: null }));

  // Outside Topics, by program. What init collected belongs to nobody we can name.
  const programs = new Map<string, AttrRow[]>();
  for (const r of loose) {
    const name = programOf(r.command);
    programs.set(name, [...(programs.get(name) ?? []), r]);
  }
  const programNodes = [...programs].map(([name, rows]) => {
    const reaped = sum(rows.filter((r) => r.pid !== 1).map((r) => input.reaped.get(r.pid) ?? null));
    return node(`program:${name}`, "program", {
      title: name, count: rows.length, memMB: mb(rows.reduce((s, r) => s + r.memKB, 0)),
      cpuPct: share(sum([...rows.map((r) => r.cpu), reaped])),
    });
  });
  const other = group("other", "other", fold("other", programNodes, MAX_PROGRAMS), { state: null, startedAt: null });
  const measured = group("topics", "topics", topics, { state: null });

  // Rows and total are two instruments: whatever the cause, the rows never claim more than the machine did.
  const total = input.totalCpuPct;
  const raw = sum([measured.cpuPct, other.cpuPct]);
  const excess = total === null || raw === null ? 0 : Math.max(0, raw - total);
  const [topicsNode, otherNode] = excess > 0 ? withinTotal([measured, other], raw!, total!) : [measured, other];

  const accountedCpu = sum([topicsNode!.cpuPct, otherNode!.cpuPct]);
  const accountedMem = sum([topicsNode!.memMB, otherNode!.memMB]);
  const collected = share(input.reaped.get(1) ?? null);
  const looseCpu = total === null || accountedCpu === null ? null : Math.max(0, total - accountedCpu);
  const collectedCpu = looseCpu === null || collected === null ? null : Math.min(collected, looseCpu);
  const unattributed = node("unattributed", "unattributed", {
    cpuPct: looseCpu,
    memMB: input.totalMemMB === null || accountedMem === null ? null : Math.max(0, input.totalMemMB - accountedMem),
    children: looseCpu === null || !input.reapedMeasured ? [] : [
      ...(collectedCpu === null ? [] : [node("unattributed:collected", "collected", { cpuPct: collectedCpu })]),
      node("unattributed:kernel", "kernel", { cpuPct: looseCpu - (collectedCpu ?? 0) }),
    ],
  });

  const root = node("machine", "machine", {
    cpuPct: total, memMB: input.totalMemMB,
    children: [...[topicsNode!, otherNode!].sort(byWeight), unattributed],
  });
  return { root: rounded(root), overPct: total === null || raw === null ? null : round2(excess) };
}

/**
 * Brings the rows back within the measured total. The `ended` rows go first:
 * they are inferred from counters, the others were read on a live process.
 * Only past that is everything scaled alike. Work elsewhere is not touched.
 */
function withinTotal(nodes: ConsumptionNode[], raw: number, total: number): ConsumptionNode[] {
  const endedIn = (n: ConsumptionNode): number => (n.elsewhere !== null ? 0
    : n.kind === "ended" ? n.cpuPct ?? 0 : n.children.reduce((s, c) => s + endedIn(c), 0));
  const ended = nodes.reduce((s, n) => s + endedIn(n), 0);
  const keepEnded = ended > 0 ? Math.max(0, ended - (raw - total)) / ended : 1;
  const live = raw - ended;
  const keepLive = live > total ? total / live : 1;
  const fit = (n: ConsumptionNode): ConsumptionNode => {
    if (n.elsewhere !== null) return n;
    if (!n.children.length) {
      return n.cpuPct === null ? n : { ...n, cpuPct: n.cpuPct * (n.kind === "ended" ? keepEnded : keepLive) };
    }
    const children = n.children.map(fit);
    return { ...n, children, cpuPct: sum(children.filter((c) => c.elsewhere === null).map((c) => c.cpuPct)) };
  };
  return nodes.map(fit);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function rounded(n: ConsumptionNode): ConsumptionNode {
  return {
    ...n,
    cpuPct: n.cpuPct === null ? null : round2(n.cpuPct),
    memMB: n.memMB === null ? null : round2(n.memMB),
    children: n.children.map(rounded),
  };
}

/** One session's branch: its row by node id, or by the chat key it opens. */
export function findBranch(root: ConsumptionNode, key: string): ConsumptionNode | null {
  if (root.id === key || root.open?.sessionKey === key) return root;
  for (const c of root.children) {
    const hit = findBranch(c, key);
    if (hit) return hit;
  }
  return null;
}
