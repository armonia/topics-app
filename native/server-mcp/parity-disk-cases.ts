/**
 * The `disk_usage` inputs of `parity.test.ts`: a map with every shape the text
 * can take, and the two answers of a server without disks.
 */
const ok = (json: unknown) => ({ json });

const diskFolder = (path: string, over: Record<string, unknown> = {}) => ({ path, name: path, bytes: 12_340_000_000, reclaimBytes: 1_200_000_000, unreadable: 0, children: [], ...over });
const diskMap = (writerCardId: string) => ({
  scanner: true, measuredAt: "2026-12-28T07:00:00.000Z",
  volumes: [{
    mount: "/", totalBytes: 994e9, freeBytes: 75e9, usedBytes: 919e9, unmeasuredBytes: 3e9, overcountBytes: 1e8, grownBytes: -2e9, unmeasuredGrownBytes: null, sinceHours: 24,
    uses: [
      { use: "apps", bytes: 5e10, partial: true, folders: [diskFolder("/a", { children: [diskFolder("/a/b", { unreadable: 2 })], rest: { count: 7, bytes: 9e8 } }), ...["/b", "/c", "/d", "/e", "/f"].map((p) => diskFolder(p))] },
      { use: "files", bytes: null, partial: true, folders: [diskFolder("/shut", { bytes: null, reclaimBytes: null, unreadable: 1 })] },
    ],
  }],
  growth: [
    { path: "/a", use: "apps", bytes: 5e8, sinceHours: 24, writer: { project: "p", card: { id: writerCardId, title: "t" }, chat: { id: "c", name: "n" } } },
    { path: "/b", use: "apps", bytes: 2e8, sinceHours: 3, writer: null },
  ],
});

export const diskUsageCases = (writerCardId: string) => [
  { replies: [
    ok({ map: diskMap(writerCardId), peers: [{ name: "node", state: "ok", fetchedAt: "2026-12-28T06:00:00.000Z", map: { scanner: false, measuredAt: null, volumes: [], growth: [] } }, { name: "old", state: "unsupported", fetchedAt: null, map: null }] }),
    ok({ entries: [{ label: "npm", command: "npm cache clean", bytes: 4e9, effect: "redownload" }, { label: "shown", command: null, bytes: 4e9, effect: "none" }] }),
  ] },
  { replies: [ok({}), ok({ entries: [] })] },
];
