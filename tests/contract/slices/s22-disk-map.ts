/**
 * S22, the map of each disk (SYSTEM-DISK-11): the screen's routes answer on
 * both servers. What a round measures is in `disk-map.test.ts`: the disks of a
 * machine are its own, so only the shape of an answer is compared here.
 *
 * @covers SYSTEM-DISK-11
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "../target";
import type { Case } from "../cases";

export function cases(target: Target, _repo: string): Case[] {
  // No default places: a round started here must not walk the machine under test.
  if (target.appDataDir) {
    mkdirSync(target.appDataDir, { recursive: true });
    writeFileSync(join(target.appDataDir, "disk-map.config.json"), JSON.stringify({ defaults: false }));
  }
  return [
    { name: "the maps of every machine", method: "GET", path: "/api/disk-space/machines", match: "keys" },
    { name: "the map of this machine", method: "GET", path: "/api/disk-space/map", match: "keys" },
    { name: "a measure is asked", method: "POST", path: "/api/disk-space/map/measure", match: "keys" },
    { name: "a measure is stopped", method: "POST", path: "/api/disk-space/map/stop", match: "keys" },
    { name: "a measure is not read", method: "GET", path: "/api/disk-space/map/measure", match: "keys" },
  ];
}
