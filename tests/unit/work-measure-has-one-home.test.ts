/**
 * TIME AGAINST ESTIMATE HAS ONE HOME.
 *
 * Eleven components each said it their own way, and two of them on the same
 * card disagreed. `WorkMeter` draws it, `meterReading` places it: a file that
 * computes the time left on its own, or writes the estimate in words of its
 * own, is the twelfth. The exceptions are the surfaces that have not moved to
 * the line yet; one that no longer needs its exception turns this red too.
 *
 * @covers KANBAN-WORK-METER-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../client/src");
const HOME: Record<string, string> = {
  "lib/meterReading.ts": "the positions and the minutes",
  "lib/meterText.ts": "the words",
  "components/Board/WorkMeter.tsx": "the drawing",
  "lib/etaText.ts": "the writer of the minutes, and the countdown in words",
  // Still in words, until their surface moves to the line.
  "components/Board/TaskCountdown.tsx": "the sub-agents' rows and the bell",
  "lib/workLine.ts": "tab, agents list, tray",
};
const NAMES = /\bworkMeasure\(|\b(?:firstMs|reviseAtMs|revisedMs|leftMs|overMs|currentMs)\b|['"]board\.countdown\.|['"]meter\.(?!title)/;

test("no other client file computes or words the estimate", () => {
  const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: ROOT })]
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !/\.test\.tsx?$|^lib\/i18n|^ui-gallery\/|^demo\//.test(f));
  expect(files.filter((f) => NAMES.test(readFileSync(join(ROOT, f), "utf8"))).sort()).toEqual(Object.keys(HOME).sort());
});
