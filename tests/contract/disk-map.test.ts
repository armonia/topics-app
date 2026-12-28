/**
 * A round of the disk map, black box, on either server: a folder is weighed,
 * uses plus not measured make the used space, and nothing is counted twice.
 * The Bun server has a scanner only where the native module is built
 * (`scripts/build-native-addon.sh`); without it the round cases are skipped.
 *
 * @covers SYSTEM-DISK-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";
import type { DiskMachines, DiskMap } from "../../shared/disk-map";

let target: Target;

beforeAll(async () => {
  target = await startTarget();
}, 120_000);

afterAll(async () => {
  await target?.stop();
}, 60_000);

const read = async <T>(path: string, method = "GET"): Promise<T> => (await fetch(target.base + path, { method })).json() as Promise<T>;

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
});
