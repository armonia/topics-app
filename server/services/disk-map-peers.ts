/**
 * The maps of the paired machines. Each node measures itself; this server asks
 * for the saved result and keeps the last copy, so the screen never waits on a
 * node and still shows one that is asleep.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DiskMap, DiskPeer } from "../../shared/disk-map";
import { NODE_SESSION_COOKIE, type FetchLike } from "./node-client";

interface PeersDeps {
  dataDir: string;
  /** The paired nodes, this machine and the cloud left out. */
  nodes: () => Array<{ id: string; name: string; baseUrl: string }>;
  tokenOf: (machineId: string) => string | null;
  fetch?: FetchLike;
  now?: () => number;
}

const ASK_EVERY_MS = 60 * 1000;
const TIMEOUT_MS = 10_000;

type Kept = Pick<DiskPeer, "state" | "fetchedAt" | "map">;

export function createDiskMapPeers(deps: PeersDeps) {
  const { dataDir } = deps;
  const file = join(dataDir, "disk-map-peers.json");
  const now = deps.now ?? Date.now;
  const ask = deps.fetch ?? fetch;
  let kept: Record<string, Kept> = {};
  try { kept = JSON.parse(readFileSync(file, "utf8")) as Record<string, Kept>; }
  catch { /* nothing received yet */ }
  const asked = new Map<string, number>();

  async function read(node: { id: string; baseUrl: string }): Promise<void> {
    const before = kept[node.id];
    const failed = (state: DiskPeer["state"]): Kept => ({ state, fetchedAt: before?.fetchedAt ?? null, map: before?.map ?? null });
    const token = deps.tokenOf(node.id);
    let next: Kept = failed("unreachable");
    if (token) {
      try {
        const res = await ask(`${node.baseUrl}/api/disk-space/map`, {
          headers: { Accept: "application/json", Cookie: `${NODE_SESSION_COOKIE}=${token}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        // An older build has no such route, or does not let a node credential reach it.
        if (res.status === 404 || res.status === 403) next = failed("unsupported");
        else if (res.ok) {
          const map = (await res.json()) as DiskMap;
          next = Array.isArray(map?.volumes) ? { state: "ok", fetchedAt: new Date(now()).toISOString(), map } : failed("unsupported");
        }
      } catch { /* asleep or away: the last map stays */ }
    }
    kept[node.id] = next;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(kept));
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      console.warn("[disk-map] a node's map not saved:", e instanceof Error ? e.message : e);
    }
  }

  /** What is already here, at once. A node not asked for a minute is asked behind the answer. */
  function list(): DiskPeer[] {
    return deps.nodes().map((node) => {
      if (now() - (asked.get(node.id) ?? 0) >= ASK_EVERY_MS) {
        asked.set(node.id, now());
        void read(node);
      }
      return { machineId: node.id, name: node.name, ...(kept[node.id] ?? { state: "waiting" as const, fetchedAt: null, map: null }) };
    });
  }

  return { list };
}

export type DiskMapPeers = ReturnType<typeof createDiskMapPeers>;
