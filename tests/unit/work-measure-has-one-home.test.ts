/**
 * TIME AGAINST ESTIMATE HAS ONE HOME.
 *
 * Eleven components each said it their own way, and two of them on the same
 * card disagreed. `WorkMeter` draws it, `meterReading` places it: a file that
 * computes the time left on its own, or writes the estimate in words of its
 * own, is the twelfth. The places with only text (a tab's tooltip, the tray)
 * take their sentence from `meterText`.
 *
 * @covers KANBAN-WORK-METER-01, KANBAN-WORK-METER-03
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../client/src");
const HOME: Record<string, string> = {
  "lib/meterReading.ts": "the positions and the minutes",
  "lib/meterText.ts": "the words",
  "components/Board/WorkMeter.tsx": "the drawing",
  "lib/minutesText.ts": "the writer of the minutes",
  "components/Board/CardSteps.tsx": "the word «of», between steps",
};
const NAMES = /\bworkMeasure\(|\b(?:firstMs|reviseAtMs|revisedMs|leftMs|overMs|currentMs)\b|['"]meter\.(?!title)/;

test("no other client file computes or words the estimate", () => {
  const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: ROOT })]
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !/\.test\.tsx?$|^lib\/i18n|^ui-gallery\/|^demo\//.test(f));
  expect(files.filter((f) => NAMES.test(readFileSync(join(ROOT, f), "utf8"))).sort()).toEqual(Object.keys(HOME).sort());
});

/** What is written apart, and why. */
const APART: Record<string, string> = {
  "components/Board/format.ts": "an age in hours or days: how long a review has waited",
  "components/Sidebar/SidebarSystemMenu.tsx": "an age: when the bundle was built",
  "components/Sidebar/TopSessionsSection.tsx": "an age in hours or days",
  "components/Sidebar/TopicsMenuItems.tsx": "an age: when the bundle was built",
  "state/workLongevity.ts": "an age: how long ago a row last moved",
};

test("a duration has one writer", () => {
  const own = /`\$\{[^`}]*\}(?:m|h|s)(?: \$\{[^`}]*\}(?:m|s))?`/;
  const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: ROOT })]
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !/\.test\.tsx?$|^ui-gallery\/|^ui\/|^demo\//.test(f));
  expect(files.filter((f) => own.test(readFileSync(join(ROOT, f), "utf8"))).sort()).toEqual(Object.keys(APART).sort());
});
