/**
 * A round of the disk map, black box, on either server: a folder is weighed,
 * uses plus not measured make the used space, and nothing is counted twice.
 * The Bun server has a scanner only where the native module is built
 * (`scripts/build-native-addon.sh`); without it the round cases are skipped.
 *
 * @covers SYSTEM-DISK-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";
import type { DiskFolder, DiskMachines, DiskMap } from "../../shared/disk-map";

let target: Target;

beforeAll(async () => {
  target = await startTarget();
}, 120_000);

afterAll(async () => {
  await target?.stop();
}, 60_000);

const read = async <T>(path: string, method = "GET"): Promise<T> => (await fetch(target.base + path, { method })).json() as Promise<T>;

/** Asks for a round and waits for its end. */
async function round(): Promise<DiskMap> {
  await read("/api/disk-space/map/measure", "POST");
  for (const until = Date.now() + 90_000; ;) {
    const map = await read<DiskMap>("/api/disk-space/map");
    if (!map.measuring) return map;
    if (Date.now() > until) throw new Error(`the round did not end:\n${target.log().slice(-4000)}`);
    await Bun.sleep(200);
  }
}

describe("disk map", () => {
  test("a round weighs the folders and every used byte is in a use or not measured", async () => {
    const folder = join(target.home, "weighed");
    mkdirSync(join(folder, "inner"), { recursive: true });
    writeFileSync(join(folder, "inner", "data.bin"), Buffer.alloc(4 * 1024 * 1024, 7));
    mkdirSync(target.appDataDir, { recursive: true });
    writeFileSync(join(target.appDataDir, "disk-map.config.json"), JSON.stringify({ defaults: false, add: [{ use: "files", path: folder }] }));

    const before = await read<DiskMachines>("/api/disk-space/machines");
    expect(before.peers).toEqual([]);
    expect(before.map.measuredAt).toBeNull();
    if (!before.map.scanner) {
      // The Rust binary with Bun behind it still answers this route from Bun.
      expect(process.env.TOPICS_CONTRACT_SERVER_CMD ?? "", "a port without Bun has its own scanner").not.toContain('"TOPICS_RUST_SOLO=1"');
      console.log("[contract] no native module here: the round of Bun is not measured");
      return;
    }

    await read("/api/disk-space/map/measure", "POST");
    let map = await read<DiskMap>("/api/disk-space/map");
    for (let i = 0; i < 100 && (map.measuring || !map.measuredAt); i++) {
      await Bun.sleep(200);
      map = await read<DiskMap>("/api/disk-space/map");
    }
    expect(map.measuredAt).toBeString();
    const volume = map.volumes.find((v) => v.uses.length > 0)!;
    const [use] = volume.uses;
    expect([use!.use, use!.partial, use!.folders.length]).toEqual(["files", false, 1]);
    expect(use!.bytes).toBeGreaterThanOrEqual(4 * 1024 * 1024);
    expect(use!.folders[0]!.children.map((c) => c.name)).toEqual(["inner"]);
    expect(volume.uses.reduce((sum, u) => sum + (u.bytes ?? 0), 0) + volume.unmeasuredBytes).toBe(volume.usedBytes);
    expect(volume.overcountBytes).toBe(0);
  }, 60_000);

  test("a round cut by a real restart goes on: what it had read is not read again until the next one", async () => {
    if (!(await read<DiskMap>("/api/disk-space/map")).scanner) return;
    const [small, wide] = [join(target.home, "small"), join(target.home, "wide")];
    mkdirSync(small);
    writeFileSync(join(small, "before.bin"), Buffer.alloc(64 * 1024, 7));
    // Wide enough that the kill always lands before its end.
    for (let a = 0; a < 200; a++) for (let b = 0; b < 200; b++) mkdirSync(join(wide, String(a), String(b)), { recursive: true });
    writeFileSync(join(target.appDataDir, "disk-map.config.json"), JSON.stringify({ defaults: false, add: [small, wide].map((path) => ({ use: "files", path })) }));
    const begun = () => (JSON.parse(readFileSync(join(target.appDataDir, "disk-map.json"), "utf8")) as { startedAt: string; underWay?: boolean });
    // One file for each folder read whole. Those of the case above are not of this round.
    const state = join(target.appDataDir, "disk-round");
    const whole = () => readdirSync(state).filter((f) => f.endsWith(".folders"));
    const earlier = whole();
    const bytes = (map: DiskMap, path: string) => map.volumes.flatMap((v) => v.uses).flatMap((u): DiskFolder[] => u.folders).find((f) => f.path === path)?.bytes;

    await read("/api/disk-space/map/measure", "POST");
    for (const until = Date.now() + 60_000; !whole().some((f) => !earlier.includes(f));) {
      if (Date.now() > until) throw new Error(`no folder was read:\n${target.log().slice(-4000)}`);
      await Bun.sleep(2);
    }
    let cut = begun();
    await target.restart(() => {
      cut = begun();
      expect(whole().filter((f) => !earlier.includes(f)), "the kill came after the second folder").toHaveLength(1);
      writeFileSync(join(small, "after.bin"), Buffer.alloc(4 * 1024 * 1024, 7));
    });
    expect(cut.underWay).toBe(true);

    const resumed = await round();
    expect(begun().startedAt).toBe(cut.startedAt);
    expect(resumed.measuredAt).toBeString();
    expect(resumed.measuredAt! >= cut.startedAt).toBe(true);
    expect(bytes(resumed, small)).toBeGreaterThanOrEqual(64 * 1024);
    expect(bytes(resumed, small)).toBeLessThan(4 * 1024 * 1024);
    expect(bytes(resumed, wide)).toBeNumber();

    const next = await round();
    expect(begun().startedAt > cut.startedAt).toBe(true);
    expect(bytes(next, small)).toBeGreaterThanOrEqual(4 * 1024 * 1024);
  }, 240_000);
});
