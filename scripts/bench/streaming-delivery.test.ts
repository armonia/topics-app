/**
 * What the ratios of the streaming bench must not depend on: the driver, which
 * transcript is measured first, and what the page was doing while it was
 * calibrated. The first two are decided by how the spec is
 * written, and the browser run that would show them is a CI job, so the spec is
 * read here. The delivery itself runs in `useWebSocket.benchFeed.test.ts`.
 *
 * @covers STREAMB-03
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installProbe } from "../../tests/e2e/helpers/bench-streaming-probe";

const spec = readFileSync(resolve(import.meta.dir, "../../tests/e2e/bench-streaming.spec.ts"), "utf8");

/** From `start` to the closing brace on the same column. */
function block(start: string, indent = ""): string {
  const at = spec.indexOf(start);
  expect(at, `not found in the spec: ${start}`).toBeGreaterThan(-1);
  return spec.slice(at, spec.indexOf(`\n${indent}}`, at));
}

test("a burst is started in the page and never sent frame by frame by the driver", () => {
  const body = block("async function runBurst(");
  expect(body).not.toContain(".send(");
  expect(body).toContain("window.__benchFeed(");
});

test("the first test takes the seeding and measures no transcript", () => {
  const suite = spec.slice(spec.indexOf("test.describe.serial("));
  const [first] = suite.match(/\n {2}test\("[^"]+"/) ?? [];
  expect(first).toBeDefined();
  expect(block(first!.trim(), "  ")).not.toContain("measureTranscript");
});

test("the idle rate is the rate of an idle page, even when the page was busy for most of the calibration", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { window: g.window, performance: g.performance };
  let clock = 0;
  // A tenth of a millisecond a round trip when free, ten times that when busy.
  const step = (): number => (clock >= 400 ? 0.1 : 1);
  try {
    g.window = {};
    g.performance = { now: () => (clock += step()) };
    installProbe();
    const calibration = await window.__benchStream!.calibrate(600);
    expect(calibration.idleRatePerMs).toBeCloseTo(10, 0);
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete g[name]; else g[name] = value; }
  }
});
