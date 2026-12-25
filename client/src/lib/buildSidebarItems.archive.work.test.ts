/**
 * A TOPIC CHANGE DOES NOT COPY THE ARCHIVE.
 *
 * Every topic:updated hands the sidebar a new topic map, and the map is mostly
 * archive (16,000 topics on the real workspace). The index used to copy it whole
 * twice (agents out, worktree topics remapped), list the copy again, and let the
 * attention roll-up list it once more: ~15 MB a minute of garbage under the real
 * frames. Now one shared list is read once per map, and only the live topics are
 * copied.
 *
 * The work is counted on the map-sized calls: Object.values / entries / keys /
 * fromEntries over at least N items, during the rebuild that follows a change.
 *
 * @covers ATTN-COST-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { buildSidebarItems } from "./buildSidebarItems";
import type { AttentionSnapshot } from "../../../shared/attention";
import type { Topic } from "../types";

const N = 2_000;

function map(): Record<string, Topic> {
  const out: Record<string, Topic> = {};
  for (let i = 0; i < N; i++) {
    const id = `t${i}`;
    out[id] = {
      id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
      createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z",
      archived: i % 20 !== 0, projectPath: i % 2 ? "/work/app" : "/work/app-wt",
    } as Topic;
  }
  return out;
}

const saved = { values: Object.values, entries: Object.entries, keys: Object.keys, fromEntries: Object.fromEntries };
afterEach(() => Object.assign(Object, saved));

/** Counts the calls that walk or build a whole map while `run` runs. */
function mapSizedCalls(run: () => void): number {
  let calls = 0;
  const big = (x: unknown) => {
    const n = Array.isArray(x) ? x.length : x && typeof x === "object" ? saved.keys(x).length : 0;
    if (n >= N) calls++;
  };
  Object.assign(Object, {
    values: (o: object) => { big(o); return saved.values(o); },
    entries: (o: object) => { big(o); return saved.entries(o); },
    keys: (o: object) => { big(o); return saved.keys(o); },
    fromEntries: (e: Iterable<readonly [PropertyKey, unknown]>) => { const a = [...e]; big(a); return saved.fromEntries(a); },
  });
  try { run(); } finally { Object.assign(Object, saved); }
  return calls;
}

describe("sidebar rebuild after a topic change", () => {
  test("lists the map once, copies no map-sized object", () => {
    const worktreeRoots = { "/work/app-wt": "/work/app" };
    const before = map();
    buildSidebarItems({ topics: before, worktreeRoots, showArchived: false });
    const after = { ...before, t0: { ...before.t0!, name: "renamed" } };
    expect(mapSizedCalls(() => buildSidebarItems({ topics: after, worktreeRoots, showArchived: false }))).toBeLessThanOrEqual(1);
  });
});

/**
 * The one-pass index must read the map as the old pipeline did: agents' sessions
 * out, worktree topics remapped, then grouped. A map derived that way by hand,
 * with no worktree roots left to apply, must give the same whole sidebar.
 * Random maps, fixed seed, acyclic parentage (a topic only names an earlier one).
 */
describe("one-pass index equals the derive-then-group pipeline", () => {
  let seed = 20261222;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(random() * a.length)]!;
  const PATHS = ["/w/app", "/w/site", "/w/app-wt1", "/w/site-wt2", "/w/solo", undefined] as const;
  const ROOTS = { "/w/app-wt1": "/w/app", "/w/site-wt2": "/w/site" };
  const snap = (subject: string, over: Partial<AttentionSnapshot>): AttentionSnapshot => ({
    subject, state: "idle", reason: null, outcome: null, detail: null, since: "2026-10-03T10:00:00.000Z",
    epoch: 0, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
  });

  function randomMap(): Record<string, Topic> {
    const n = 5 + Math.floor(random() * 30);
    const out: Record<string, Topic> = {};
    for (let i = 0; i < n; i++) {
      const id = `t${i}`;
      const earlier = i > 0 ? `topic:t${Math.floor(random() * i)}` : undefined;
      out[id] = {
        id, name: `N${i}`, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
        createdAt: `2026-11-0${1 + (i % 9)}T10:00:00.000Z`, updatedAt: `2026-11-0${1 + ((i * 7) % 9)}T10:00:00.000Z`,
        archived: random() < 0.6, projectPath: pick(PATHS),
        ...(earlier && random() < 0.2 ? { subagentOf: earlier } : {}),
        ...(earlier && random() < 0.1 ? { adoptedBy: earlier } : {}),
        ...(random() < 0.15 ? { standalone: true } : {}),
      } as Topic;
    }
    return out;
  }

  const derive = (topics: Record<string, Topic>): Record<string, Topic> => Object.fromEntries(Object.entries(topics).map(([id, t]) => {
    const root = t.projectPath ? ROOTS[t.projectPath as keyof typeof ROOTS] : undefined;
    return [id, root ? { ...t, projectPath: root } : t];
  }));

  /** The folder sign is what the remap adds and a derived map cannot know. */
  const unsigned = (items: unknown): unknown => JSON.parse(JSON.stringify(items, (key, value) => (key === "worktreeFolder" ? undefined : value)));

  test("400 random maps, archived and restored, give the same whole sidebar", () => {
    for (let i = 0; i < 200; i++) {
      const first = randomMap();
      const toggled = { ...first };
      for (const id of Object.keys(toggled)) if (random() < 0.2) toggled[id] = { ...toggled[id]!, archived: !toggled[id]!.archived };
      for (const topics of [first, toggled]) {
        const subjects = Object.keys(topics).filter(() => random() < 0.3).map((id) => `topic:${id}`);
        const attention = new Map(subjects.map((s) => [s, snap(s, { state: pick(["working", "needs-you", "finished"] as const), lit: random() < 0.7, epoch: 1 })]));
        const rest = { showArchived: random() < 0.4, attention, workspaceProjects: random() < 0.5 ? ["/w/app"] : [], pinnedIds: new Set(Object.keys(topics).filter(() => random() < 0.1)) };
        expect(unsigned(buildSidebarItems({ topics, worktreeRoots: ROOTS, ...rest }))).toEqual(unsigned(buildSidebarItems({ topics: derive(topics), worktreeRoots: {}, ...rest })));
      }
    }
  });
});
