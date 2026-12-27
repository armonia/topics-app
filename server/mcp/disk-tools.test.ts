/**
 * @covers SYSTEM-DISK-11
 */
import { expect, test } from "bun:test";
import { callDiskUsage } from "./disk-tools";

test("disk_usage answers from the saved map with reads only", async () => {
  const calls: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    if (!url.endsWith("/machines")) return Response.json({ measuring: false, entries: [{ id: "npm", label: "npm cache", bytes: 3e9, command: "npm cache clean", effect: "redownload", measuredAt: null }] });
    return Response.json({
      map: {
        scanner: true, measuring: false, measuredAt: "2026-01-01T00:00:00Z",
        volumes: [{ mount: "/", totalBytes: 100e9, freeBytes: 40e9, usedBytes: 60e9, unmeasuredBytes: 50e9, overcountBytes: 0, grownBytes: null, unmeasuredGrownBytes: null, sinceHours: null,
          uses: [{ use: "cache", bytes: 10e9, folders: [{ path: "/c", name: "/c", bytes: 10e9, reclaimBytes: 7e9, unreadable: 0, measuredAt: "", children: [] }] }] }],
        growth: [{ path: "/c/x", use: "cache", bytes: 2e9, sinceHours: 24, writer: { project: "app" } }],
      },
      peers: [{ machineId: "n", name: "Node", state: "waiting", fetchedAt: null, map: null }],
    });
  }) as unknown as typeof fetch;
  const text = await callDiskUsage({ baseUrl: "http://x", sessionKey: "topic:a" } as Parameters<typeof callDiskUsage>[0], {}, fake);
  expect(calls.sort()).toEqual(["GET /api/disk-space", "GET /api/disk-space/machines"]);
  expect(text).toContain("npm cache: 3.0 GB (redownload)");
  expect(text).toContain("50.0 GB not measured");
  expect(text).toContain("/c: 10.0 GB, removing frees 7.0 GB");
  expect(text).toContain("+2.0 GB in 24 h (project app)");
  expect(text).toContain("no map: waiting");
});
