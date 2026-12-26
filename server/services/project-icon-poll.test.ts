/**
 * The icon watch arms its folders without an operating system watch, and still
 * sees a file that appears, is rewritten or goes away.
 *
 * @covers LOOPLAG-07
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollRestMs } from "./project-icon-poll";
import { createProjectIconWatch, type ProjectIconFrame } from "./project-icon-watch";
import { resolveProjectIcon } from "../lib/project-icon";
import { slackMs } from "../../tests/helpers/time-slack";

let root = "";
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

async function until(cond: () => boolean): Promise<boolean> {
  const deadline = Date.now() + Math.min(slackMs(8_000), 25_000);
  while (Date.now() < deadline && !cond()) await Bun.sleep(20);
  return cond();
}

describe("arming the icon watch", () => {
  test("no fs.watch, and an icon that appears, changes and goes away is pushed", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "icon-poll-")));
    const spy = spyOn(fs, "watch");
    const frames: ProjectIconFrame[] = [];
    const watch = createProjectIconWatch({ push: (f) => frames.push(f), debounceMs: 10 });
    try {
      watch.observe(root, root, resolveProjectIcon(root));
      expect(watch.watchedDirs(root)).toContain(root);
      const icon = join(root, "favicon.svg");
      writeFileSync(icon, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      expect(await until(() => frames.length === 1)).toBe(true);
      writeFileSync(icon, '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22"/>');
      expect(await until(() => frames.length === 2)).toBe(true);
      unlinkSync(icon);
      expect(await until(() => frames.length === 3)).toBe(true);
      expect(frames[2]!.version).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      watch.close();
      spy.mockRestore();
    }
  });
});

describe("the pause between two rounds", () => {
  test("a quick round is looked at again soon, a long one is paid with a longer rest", () => {
    expect(pollRestMs(2)).toBe(1_500);
    expect(pollRestMs(50)).toBe(2_000);
  });
  test("a slow round on a loaded machine does not keep a changed icon waiting", () => {
    // 382 ms a round and 81 ms of CPU, measured on 74 real folders: under 3% of a core.
    expect(pollRestMs(382)).toBe(3_000);
    expect(81 / (382 + pollRestMs(382))).toBeLessThan(0.03);
  });
});
