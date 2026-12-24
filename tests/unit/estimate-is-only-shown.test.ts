/**
 * THE ESTIMATE IS SHOWN, NOT OBEYED.
 *
 * It says how long a card like this one took. Whoever admits, stops, retries or
 * alerts decides on time limits of its own: with the estimate in that path, a
 * change of how it is computed would change what the machine does. A reader
 * that is not on this list is that change arriving unseen.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const READERS: Record<string, string> = {
  "server/services/tasks/work-clock.ts": "writes it at the first start, and marks its revision",
  "server/services/tasks/shared-task-mapping.ts": "puts it on the card that travels",
  "server/lib/subagent-store.ts": "writes and reads a sub-agent's",
  "server/routes/live-work.ts": "puts it on the sub-agent's row",
};
const NAMES = /\bestimate_(?:first|revise_at|revised)_ms\b|\b(?:estimatePlan|estimateBasis|workMeasure|subagentPlan|childEstimate|EstimatePlan)\b|\b(?:firstMs|reviseAtMs|revisedMs)\b/;

test("no other server file names the estimate", () => {
  const files = [...new Bun.Glob("server/**/*.ts").scanSync({ cwd: ROOT })]
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !/\.test\.ts$|\/db\/(?:migrations-embedded|test-schema)\.ts$/.test(f));
  const readers = files.filter((f) => NAMES.test(readFileSync(join(ROOT, f), "utf8")));
  expect(readers.sort()).toEqual(Object.keys(READERS).sort());
});
