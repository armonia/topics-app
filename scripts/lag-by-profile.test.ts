/**
 * Sums the [LAG] ms of a server log per profile.
 *
 * @covers LOOPLAG-04
 */
import { describe, expect, test } from "bun:test";
import { classify, isSleep, parseLagLog, summarize } from "./lag-by-profile";

const lag = (at: string, ms: number, load1: number, cpu: string) =>
  `${at} [LAG] loop stopped ${ms}ms footprint=900MB compressed=10MB resident=800MB disk-faults=+0 load1=${load1.toFixed(2)} cpu=${cpu} queued=+0ms`;
const prof = (at: string, under: string) => `${at} [LAG-PROFILE] samples=40 self: timed@scripts/lib/db/db-slow-log.ts:57 61% | under: ${under}`;

const LOG = [
  lag("2026-12-16T16:45:00.000Z", 1800, 12.3, "+900ms"),
  prof("2026-12-16T16:45:00.000Z", "timed@scripts/lib/db/db-slow-log.ts:57 61%, all 43%, notifyMemoryQueue@server/services/task-dispatcher-queue.ts:126 40%, tick@server/services/task-dispatcher-tick.ts:19 38%"),
  lag("2026-12-16T16:46:00.000Z", 1200, 8.0, "+700ms"),
  prof("2026-12-16T16:46:00.000Z", "timed@scripts/lib/db/db-slow-log.ts:57 73%, all 63%, dispatchRouteTable@server/route-table.ts:135 90%, iconAllowedDirs@server/routes/projects.ts:146 55%"),
  lag("2026-12-16T16:47:00.000Z", 1500, 9.0, "+800ms"),
  prof("2026-12-16T16:47:00.000Z", "dispatchRouteTable@server/route-table.ts:135 95%, loadTopics@server/utils.ts:819 80%, topicUpdateRoutes@server/routes/topics-update.ts:50 82%"),
  lag("2026-12-16T16:48:00.000Z", 1100, 7.0, "+600ms"),
  prof("2026-12-16T16:48:00.000Z", "dispatchRouteTable@server/route-table.ts:135 70%, json 20%"),
  // No profile (the hourly cap was spent).
  "[server] " + lag("2026-12-16T16:49:00.000Z", 2000, 6.0, "+1500ms"),
  // Lid closed: long stall, no CPU.
  lag("2026-12-16T16:20:00.000Z", 305000, 58.31, "+3ms"),
  // Overloaded machine.
  lag("2026-12-16T16:50:00.000Z", 3000, 30.0, "+2000ms"),
  // Below the bar.
  lag("2026-12-16T16:51:00.000Z", 600, 5.0, "+500ms"),
  // A second dispatcher stall.
  lag("2026-12-16T16:52:00.000Z", 1300, 10.0, "+900ms"),
  prof("2026-12-16T16:52:00.000Z", "notify@server/services/dispatch-memory-queue.ts:89 50%"),
].join("\n");

describe("lag-by-profile", () => {
  test("parses every [LAG] line and pairs it with the profile of the same instant", () => {
    const entries = parseLagLog(LOG);
    expect(entries.length).toBe(9);
    expect(entries[0]!.lagMs).toBe(1800);
    expect(entries[0]!.load1).toBe(12.3);
    expect(entries[0]!.cpuMs).toBe(900);
    expect(entries[0]!.under?.get("notifyMemoryQueue@server/services/task-dispatcher-queue.ts:126")).toBe(40);
    expect(entries[4]!.under).toBeNull();
  });

  test("a specific profile beats the route table every request runs under", () => {
    const [d, icon, patch, other, none] = parseLagLog(LOG);
    expect(classify(d!.under)).toBe("dispatcher");
    expect(classify(icon!.under)).toBe("route: icon allowlist");
    expect(classify(patch!.under)).toBe("route: topics PATCH");
    expect(classify(other!.under)).toBe("route: other");
    expect(classify(none!.under)).toBe("(no profile)");
    expect(classify(new Map([["foo@bar.ts:1", 90]]))).toBe("(other)");
  });

  test("the topics router has its own name, apart from route: other, and the PATCH keeps its own", () => {
    // The frames of the 16:57, 17:06 and 17:08 stalls of 16/12: GET /api/topics.
    const list = new Map([["dispatchRouteTable@server/route-table.ts:135", 96], ["topicsRouter@server/routes/topics.ts:451", 88], ["loadTopics@server/utils.ts:819", 80], ["timed@scripts/lib/db/db-slow-log.ts:57", 70]]);
    expect(classify(list)).toBe("route: topics (loadTopics)");
    // The PATCH runs under the same router: the specific frame still names it.
    const patch = new Map([["dispatchRouteTable@server/route-table.ts:135", 96], ["topicsRouter@server/routes/topics.ts:451", 90], ["topicUpdateRoutes@server/routes/topics-update.ts:50", 60]]);
    expect(classify(patch)).toBe("route: topics PATCH");
    // A route of another router stays generic.
    expect(classify(new Map([["dispatchRouteTable@server/route-table.ts:135", 90], ["projectsRouter@server/routes/projects-x.ts:9", 50]]))).toBe("route: other");
  });

  test("sleep is a long stall with no CPU", () => {
    const e = parseLagLog(LOG);
    expect(isSleep(e.find((x) => x.lagMs === 305000)!)).toBe(true);
    expect(isSleep(e[0]!)).toBe(false);
  });

  test("sums ms per profile, heaviest first, leaving out sleep, overload and short stalls", () => {
    const s = summarize(parseLagLog(LOG));
    expect(s.byProfile[0]).toEqual({ profile: "dispatcher", count: 2, totalMs: 3100, maxMs: 1800 });
    expect(s.byProfile.map((p) => p.profile)).toEqual(["dispatcher", "(no profile)", "route: topics PATCH", "route: icon allowlist", "route: other"]);
    expect(s.realStalls).toBe(6);
    expect(s.sleepStalls).toBe(1);
    expect(s.overLoadStalls).toBe(1);
  });

  test("the window bounds the count: an hour with no real stall is the pass", () => {
    expect(summarize(parseLagLog(LOG), { since: "2026-12-16T16:53:00Z", until: "2026-12-16T17:53:00Z" }).realStalls).toBe(0);
    expect(summarize(parseLagLog(LOG), { since: "2026-12-16T16:46:30Z", until: "2026-12-16T16:48:30Z" }).realStalls).toBe(2);
  });
});
