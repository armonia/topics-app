/**
 * The node's disk reading is taken on the volume its worktrees are born on, not
 * on its home. Seen 18/12 on a Windows node: home 16 GB free, worktree volume
 * 12.7 GB free at 97-98%, and the node kept taking cards.
 *
 * The `statfs` answers here are the real `StatsFs` of this machine with only the
 * size fields changed, and the heartbeat body is the one `GET /api/version`
 * answers (`buildNodeVersionReport`), parsed by the primary's real client.
 *
 * @covers MACHINE-36
 */
import { describe, expect, test } from "bun:test";
import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNodeVersionReport } from "./node-version-report";
import { fullestWorktreeVolume, readVolume, type StatFs } from "../../scripts/lib/git/worktree-disk";
import { worktreeDiskPct } from "./machine-metrics";
import { nodeWorktreeFreeGb, worktreeDiskRoots } from "../services/worktree-root";
import { createDispatchResourceBlockFromInputs } from "../services/dispatch-memory-inputs";
import { createNodeClient, type FetchLike } from "../services/node-client";
import { diskUnderFloor, effectiveSlots, type OverflowMachine } from "../services/dispatch-overflow";
import { dispatchResourceVerdict } from "../services/dispatch-capacity";
import { DEFAULT_WORKTREE_DISK_FLOOR_GB } from "../../shared/worktree-settings";
import { resourceFloorActiveNow } from "../services/topics-check-cures";

const GB = 1e9;
const BSIZE = 4096;
const REAL = statfsSync(tmpdir());

/** A real `StatsFs` with the size of a volume of `totalGb` and `freeGb` free. */
function volume(totalGb: number, freeGb: number) {
  return { ...REAL, bsize: BSIZE, blocks: Math.round((totalGb * GB) / BSIZE), bavail: Math.round((freeGb * GB) / BSIZE), bfree: Math.round((freeGb * GB) / BSIZE) };
}

const HOME = join("/", "home-volume", "user");
const ROOT = join("/", "worktree-volume", "topics", "worktrees");

/** The machine of the incident, with the numbers of the acceptance case: home 50 GB free, worktree root 5 GB. */
const stat: StatFs = (path) => {
  if (path.startsWith(join("/", "worktree-volume"))) return volume(500, 5);
  if (path.startsWith(join("/", "home-volume"))) return volume(500, 50);
  if (path.startsWith(join("/", "other-volume"))) return volume(500, 30);
  throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
};

const noRows = { worktreeStore: { list: () => [] }, projectStore: { list: () => [] } };

async function heartbeatThroughPrimary(body: unknown) {
  const fetch: FetchLike = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const client = createNodeClient({ fetch, now: () => 0, wait: async () => {}, version: "9.9.9", hostname: "primary" });
  return client.readVersion({ baseUrl: "https://node.example:8443", token: "t" });
}

describe("the node measures the disk its worktrees are born on", () => {
  test("home 50 GB free, worktree root 5 GB: the heartbeat reports 5 GB and the node takes no new card", async () => {
    const roots = worktreeDiskRoots(ROOT, noRows);
    const report = buildNodeVersionReport({ version: "1.0.0", hostname: "node", freeMemoryMb: 32_000, cpuBusyPercent: 5, diskRoots: roots, stat });
    expect(report.freeDiskGb).toBe(5);

    const seen = await heartbeatThroughPrimary(report);
    expect(seen.freeDiskGb).toBe(5);

    const now = 1_000_000;
    const node: OverflowMachine = {
      id: "pc", name: "PC", kind: "node", online: true, resourceReport: true, slots: 4,
      freeMemoryMb: seen.freeMemoryMb!, cpuBusyPercent: seen.cpuBusyPercent!, cpuClosed: false, resourcesAtMs: now,
      freeDiskGb: seen.freeDiskGb!,
    };
    expect(effectiveSlots(node, 0, now)).toBe(0);
    expect(diskUnderFloor(seen.freeDiskGb)).toEqual({ freeGb: 5, floorGb: DEFAULT_WORKTREE_DISK_FLOOR_GB });

    // The same node with the worktrees on the roomy volume does take cards: the floor is what closed it.
    const roomy = await heartbeatThroughPrimary(buildNodeVersionReport({ version: "1.0.0", hostname: "node", freeMemoryMb: 32_000, cpuBusyPercent: 5, diskRoots: [join(HOME, ".topics", "worktrees")], stat }));
    expect(roomy.freeDiskGb).toBe(50);
    expect(effectiveSlots({ ...node, freeDiskGb: roomy.freeDiskGb! }, 0, now)).toBeGreaterThan(0);
  });

  test("the node's own floor refuses new cards on the worktree volume", () => {
    const verdict = dispatchResourceVerdict(ROOT, (p) => readVolume(p, stat)?.freeGb ?? null, undefined, true, undefined, [], DEFAULT_WORKTREE_DISK_FLOOR_GB);
    expect(verdict.kind).toBe("disk");
  });

  test("the node's dispatcher floor reads the worktree volume through the server wiring", () => {
    // The root the node's manager names, not created yet: read on the volume it will be born on.
    const ctx = { worktreeManager: { worktreesDir: () => join(ROOT, "not-yet") }, ...noRows };
    const block = createDispatchResourceBlockFromInputs({
      worktreesPath: () => ctx.worktreeManager.worktreesDir(),
      readFreeGB: () => nodeWorktreeFreeGb(ctx, stat),
      inputs: { heldMemory: () => ({ measurable: false, latestGB: null, heldGB: null, coveredMs: 0 }), isCliRuntime: () => true },
    });
    const verdict = block({ cardGB: 0.5, reservedGB: 0, reservedCards: 0, spendingHere: false, ourWorkRunning: false });
    expect(verdict.kind).toBe("disk");
    expect(nodeWorktreeFreeGb(ctx, stat)).toBeCloseTo(5, 3);
  });

  test("topics-check sees the floor on the same worktree-volume figure", () => {
    const ctx = { worktreeManager: { worktreesDir: () => ROOT }, ...noRows };
    const active = resourceFloorActiveNow({ diskGB: () => nodeWorktreeFreeGb(ctx, stat), memGB: () => 64, diskFloorGB: () => DEFAULT_WORKTREE_DISK_FLOOR_GB, runtime: () => "cli" });
    expect(active).toBe(true);
  });

  test("the disk gauge is the worktree volume's, not the home's", () => {
    expect(worktreeDiskPct([ROOT], stat)).toBe(99);
    expect(worktreeDiskPct([HOME], stat)).toBe(90);
  });

  test("with roots on more than one volume the fullest one is the reading", () => {
    expect(fullestWorktreeVolume([join("/", "other-volume", "wt"), ROOT, HOME], stat)?.freeGb).toBeCloseTo(5, 3);
  });

  test("a root not created yet is read on the volume it will be born on", () => {
    expect(readVolume(join(ROOT, "not", "there", "yet"), (p) => (p === ROOT ? volume(500, 5) : (() => { throw new Error("ENOENT"); })()))?.freeGb).toBeCloseTo(5, 3);
  });

  test("nothing readable is 'not measured', never zero", () => {
    expect(readVolume(ROOT, () => { throw new Error("EIO"); })).toBeNull();
    const report = buildNodeVersionReport({ version: "1.0.0", hostname: "node", freeMemoryMb: null, cpuBusyPercent: null, diskRoots: [ROOT], stat: () => { throw new Error("EIO"); } });
    expect("freeDiskGb" in report).toBe(false);
  });
});
