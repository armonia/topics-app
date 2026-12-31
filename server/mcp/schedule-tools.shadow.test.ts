/**
 * A job on trial (shadow) belongs to the external engine: the agent tools list
 * it apart and refuse to pause or delete it (R33).
 *
 * @covers SCHED-01
 */
import { describe, expect, test } from "bun:test";
import { callDeleteScheduledJob, callListScheduledJobs, callPauseScheduledJob } from "./schedule-tools";
import type { ParsedArgs } from "../../scripts/lib/topics-http";

const args: ParsedArgs = { baseUrl: "http://x", sessionKey: "s1" };
const job = (id: string, shadow: boolean) => ({ id, name: id, enabled: true, shadow, schedule: { kind: "every", minutes: 5 }, nextRunAt: null, lastRun: null });

function fakeFetch(calls: string[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${u.pathname}`);
    const body = u.pathname.endsWith("/trial") ? job("trial", true) : u.pathname.endsWith("/real") ? job("real", false) : { jobs: [job("real", false), job("trial", true), job("trial2", true)] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("schedule tools and jobs on trial", () => {
  test("list shows the real job once and only counts the trial ones", async () => {
    const out = await callListScheduledJobs(args, {}, fakeFetch([]));
    expect(out).toContain("real ·");
    expect(out).not.toContain("trial ·");
    expect(out).toContain("2 more on trial");
  });

  test("pause and delete refuse a trial job and never write", async () => {
    const calls: string[] = [];
    await expect(callPauseScheduledJob(args, { job_id: "trial" }, fakeFetch(calls))).rejects.toThrow(/on trial/);
    await expect(callDeleteScheduledJob(args, { job_id: "trial" }, fakeFetch(calls))).rejects.toThrow(/on trial/);
    expect(calls.every((c) => c.startsWith("GET"))).toBe(true);
  });

  test("a real job is still paused and deleted", async () => {
    const calls: string[] = [];
    expect(await callPauseScheduledJob(args, { job_id: "real" }, fakeFetch(calls))).toContain("paused");
    expect(await callDeleteScheduledJob(args, { job_id: "real" }, fakeFetch(calls))).toBe("deleted real");
    expect(calls).toContain("PATCH /api/scheduled-jobs/real");
    expect(calls).toContain("DELETE /api/scheduled-jobs/real");
  });
});
