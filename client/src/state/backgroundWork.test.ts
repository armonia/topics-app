/**
 * THE POLL KEEPS THE BACKGROUND APART FROM THE TURNS, never a turn in flight.
 *
 * A `background` row of `/api/topics/streaming` says a chat has no turn open
 * but its last turn left an agent, a Bash or a Monitor running. If such a chat
 * entered the streaming sets, `reconcileServerStreams` and the composer would
 * treat it as a reply in progress: the message queued instead of sent, and a
 * ghost turn reopened. So the poll's reading rule keeps it apart. Whether a
 * chat waits on background work is the attention state's now (the glyphs, the
 * Stop, the agent list, notifications-redesign); the poll keeps only the
 * detail the line under the transcript names.
 *
 * A later turn does not end that work: the turn row names it, and the chat
 * keeps it on the per-topic map while the composer's Stop stays the turn's.
 *
 * @covers BGVIS-01, BGVIS-02, BGVIS-05
 */
import { afterEach, describe, expect, test } from "bun:test";
import { composerStopsTasks, composerStopsWork, mergeBackgroundWork, readStreamingSnapshot, waitingOnOf, type TopicBackgroundWork } from "./backgroundWork";
import { projectWorkFrom, signalsActions, useSignalsStore } from "./signals";
import type { Topic } from "../types";

const twoTasks = [
  { type: "local_agent", description: "Verifica build" },
  { type: "local_bash", description: "Monitor deploy" },
];

describe("readStreamingSnapshot", () => {
  test("a background row goes to its own set and map, never into the streaming ones", () => {
    const snap = readStreamingSnapshot([
      { topicId: "T", sessionKey: "topic:T", state: "background", tasks: twoTasks, lastSignalAt: 1234 },
      { topicId: "U", sessionKey: "topic:U", state: "streaming" },
      { topicId: "W", sessionKey: "topic:W", state: "waiting" },
    ]);
    expect([...snap.streamingTopics]).toEqual(["U", "W"]);
    expect([...snap.streamingSessions]).toEqual(["topic:U", "topic:W"]);
    expect([...snap.waitingTopics]).toEqual(["W"]);
    expect([...snap.backgroundSessions]).toEqual(["topic:T"]);
    expect(snap.backgroundTopics.get("T")).toEqual({ sessionKey: "topic:T", tasks: twoTasks, lastSignalAt: 1234 });
  });

  test("a turn row naming the work an earlier turn left running keeps it on the topic, not on the session", () => {
    const snap = readStreamingSnapshot([
      { topicId: "T", sessionKey: "topic:T", state: "streaming", background: { tasks: twoTasks, lastSignalAt: 77 } },
      { topicId: "W", sessionKey: "topic:W", state: "waiting", background: { tasks: [], lastSignalAt: 5 } },
    ]);
    expect([...snap.streamingTopics]).toEqual(["T", "W"]);
    expect([...snap.streamingSessions]).toEqual(["topic:T", "topic:W"]);
    expect(snap.backgroundTopics.get("T")).toEqual({ sessionKey: "topic:T", tasks: twoTasks, lastSignalAt: 77 });
    // No task named: nothing to show.
    expect(snap.backgroundTopics.has("W")).toBe(false);
    // With a turn open the composer's Stop is the turn's.
    expect(snap.backgroundSessions.size).toBe(0);
  });

  test("a chat running only run_command processes names them, and offers no composer Stop that would stop nothing (BGVIS-07)", () => {
    const command = { type: "command", description: "CMDJOB", processId: "p-1", wakes: true, startedAt: 5 };
    const snap = readStreamingSnapshot([
      { topicId: "C", sessionKey: "topic:C", state: "background", tasks: [command], lastSignalAt: 0 },
      { topicId: "M", sessionKey: "topic:M", state: "background", tasks: [command, twoTasks[0]], lastSignalAt: 9 },
    ]);
    expect(snap.backgroundTopics.get("C")).toEqual({ sessionKey: "topic:C", tasks: [command], lastSignalAt: 0 });
    expect([...snap.backgroundSessions]).toEqual(["topic:M"]);
    expect(composerStopsWork([])).toBe(true);
    expect(composerStopsWork([command])).toBe(false);
  });

  test("a row from a server that does not name the tasks reads as none named", () => {
    const snap = readStreamingSnapshot([{ topicId: "T", sessionKey: "topic:T", state: "background" }]);
    expect(snap.backgroundTopics.get("T")).toEqual({ sessionKey: "topic:T", tasks: [], lastSignalAt: 0 });
  });
});

describe("mergeBackgroundWork", () => {
  const work = (lastSignalAt: number): TopicBackgroundWork => ({ sessionKey: "topic:T", tasks: [...twoTasks], lastSignalAt });

  test("an unchanged poll keeps the same map and the same entries, so no row re-renders", () => {
    const prev = new Map([["T", work(5)]]);
    expect(mergeBackgroundWork(prev, new Map([["T", work(5)]]))).toBe(prev);
  });

  test("news replaces only the entry that changed", () => {
    const kept = work(5);
    const prev = new Map([["T", work(5)], ["V", kept]]);
    const next = mergeBackgroundWork(prev, new Map([["T", work(9)], ["V", { ...kept, tasks: [...kept.tasks] }]]));
    expect(next).not.toBe(prev);
    expect(next.get("T")?.lastSignalAt).toBe(9);
    expect(next.get("V")).toBe(kept);
  });
});

describe("the signals store keeps only the poll's DETAIL", () => {
  afterEach(() => {
    signalsActions.setBackgroundDetail(new Map());
    signalsActions.setHydratedStreamTopics(new Set());
  });

  test("the poll writes the line's detail per topic, and the streaming sets stay untouched", () => {
    const snap = readStreamingSnapshot([{ topicId: "T", sessionKey: "topic:T", state: "background", tasks: twoTasks, lastSignalAt: 1 }]);
    signalsActions.setHydratedStreamTopics(snap.streamingTopics);
    signalsActions.setBackgroundDetail(snap.backgroundTopics);
    const st = useSignalsStore.getState();
    expect(st.backgroundWorkTopics.get("T")?.tasks).toEqual(twoTasks);
    expect(st.hydratedStreamTopics.has("T")).toBe(false);
    expect(st.liveStreamTopics.has("T")).toBe(false);
  });
});

describe("composerStopsTasks: the Stop on the attention state's tasks", () => {
  test("offered while one task is the CLI's own; a run_command alone or no task offers none", () => {
    expect(composerStopsTasks([{ kind: "agent" }])).toBe(true);
    expect(composerStopsTasks([{ kind: "command" }, { kind: "bash" }])).toBe(true);
    expect(composerStopsTasks([{ kind: "command" }])).toBe(false);
    expect(composerStopsTasks([])).toBe(false);
  });

  test("a card, a mail or a scheduled job the chat waits on is no work of the CLI: no Stop (BGVIS-11)", () => {
    expect(composerStopsTasks([{ kind: "card-wait" }, { kind: "mail" }, { kind: "scheduled" }])).toBe(false);
    expect(composerStopsTasks([{ kind: "card-wait" }, { kind: "bash" }])).toBe(true);
  });
});

describe("waitingOnOf: what a chat with no turn open waits for (BGVIS-10)", () => {
  test("a sub-agent comes first, then a process, then the CLI's own job", () => {
    expect(waitingOnOf([{ kind: 'bash' }, { kind: 'command' }, { kind: 'subagent' }])).toBe('subagent');
    expect(waitingOnOf([{ kind: 'bash' }, { kind: 'command' }])).toBe('process');
    expect(waitingOnOf([{ kind: 'monitor' }])).toBe('job');
  });

  test("a card, a mail and a schedule are named after a process and before the CLI's own job", () => {
    expect(waitingOnOf([{ kind: 'bash' }, { kind: 'card-wait' }])).toBe('card');
    expect(waitingOnOf([{ kind: 'mail' }, { kind: 'scheduled' }])).toBe('mail');
    expect(waitingOnOf([{ kind: 'scheduled' }, { kind: 'monitor' }])).toBe('scheduled');
    expect(waitingOnOf([{ kind: 'command' }, { kind: 'card-wait' }])).toBe('process');
    expect(waitingOnOf([{ kind: 'subagent' }, { kind: 'mail' }])).toBe('subagent');
  });

  test("a recurring schedule is not a wait, as a recurring cron is not", () => {
    expect(waitingOnOf([{ kind: 'scheduled', recurring: true }])).toBe('resuming');
  });

  test("a queued wake, or nothing named, is the chat about to resume", () => {
    expect(waitingOnOf([{ kind: 'wake' }])).toBe('resuming');
    expect(waitingOnOf([])).toBe('resuming');
  });

  test("a recurring cron is never a wait", () => {
    expect(waitingOnOf([{ kind: 'cron', recurring: true }])).toBe('resuming');
  });

  test("the composer's Stop is not offered for a sub-agent alone: its stop is the strip's", () => {
    expect(composerStopsTasks([{ kind: 'subagent' }])).toBe(false);
    expect(composerStopsTasks([{ kind: 'subagent' }, { kind: 'bash' }])).toBe(true);
  });
});

describe("projectWorkFrom: the closed folder's loader, split into active and pending (BGVIS-10)", () => {
  const bgRow = (subject: string) => ({
    subject, state: "working" as const, reason: null, outcome: null, detail: null, since: "", epoch: 0, seenEpoch: 0,
    lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [{ id: "b", kind: "bash", label: "x", startedAt: "" }],
  });
  const quiet = { live: new Set<string>(), hydrated: new Set<string>(), term: new Set<string>(), phaseActive: new Set<string>(), phaseResting: new Set<string>() };

  test("a child waiting on its job makes the folder pending, a child mid reply makes it produce", () => {
    const topics = {
      a: { id: "a", projectPath: "/p" },
      b: { id: "b", projectPath: "/p" },
      c: { id: "c", projectPath: "/q" },
    } as unknown as Record<string, Topic>;
    const rows = new Map(["topic:a", "topic:c", "topic:gone"].map((s) => [s, bgRow(s)]));
    expect(projectWorkFrom("/p", topics, [], quiet, rows)).toEqual({ active: [], pending: true });
    expect(projectWorkFrom("/p", topics, [], { ...quiet, live: new Set(["b"]) }, rows)).toEqual({ active: ["b"], pending: true });
    // The child mid reply is not counted twice as waiting.
    expect(projectWorkFrom("/q", topics, [], { ...quiet, hydrated: new Set(["c"]) }, rows)).toEqual({ active: ["c"], pending: false });
    expect(projectWorkFrom("/none", topics, [], quiet, rows)).toEqual({ active: [], pending: false });
  });

  test("a child at work with no task known is a turn just started: it works, the folder is not pending", () => {
    const topics = { b: { id: "b", projectPath: "/p" } } as unknown as Record<string, Topic>;
    const rows = new Map([["topic:b", { ...bgRow("topic:b"), background: [] }]]);
    expect(projectWorkFrom("/p", topics, [], quiet, rows)).toEqual({ active: ["b"], pending: false });
  });

  test("an archived chat does not light the folder: no row, no tab and no agent row would name it", () => {
    const topics = {
      a: { id: "a", projectPath: "/p", archived: true },
      b: { id: "b", projectPath: "/p" },
    } as unknown as Record<string, Topic>;
    const rows = new Map(["topic:a", "topic:b"].map((s) => [s, bgRow(s)]));
    expect(projectWorkFrom("/p", topics, [], quiet, rows).pending).toBe(true);
    rows.delete("topic:b");
    expect(projectWorkFrom("/p", topics, [], quiet, rows).pending).toBe(false);
  });

  test("a plain shell never rolls up, a Claude Code terminal busy on its pty produces", () => {
    const terms = [
      { id: "sh", type: "shell", cwd: "/p" },
      { id: "cc", type: "claude-code", cwd: "/p/sub" },
    ] as unknown as Parameters<typeof projectWorkFrom>[2];
    const busy = { ...quiet, term: new Set(["sh", "cc"]) };
    expect(projectWorkFrom("/p", {}, terms, busy, new Map())).toEqual({ active: ["cc"], pending: false });
  });
});
