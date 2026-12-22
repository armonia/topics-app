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
    buildSidebarItems({ topics: before, worktreeRoots });
    const after = { ...before, t0: { ...before.t0!, name: "renamed" } };
    expect(mapSizedCalls(() => buildSidebarItems({ topics: after, worktreeRoots }))).toBeLessThanOrEqual(1);
  });
});
