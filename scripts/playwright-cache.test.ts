/**
 * scripts/playwright-cache.test.ts - the Playwright browser set is written on main and only read elsewhere.
 *
 * WHY. A cache entry saved by a pull request or a merge group is readable by that ref alone. On 13/12/2026 every
 * PR saved its own copy of the browser set (12.6 GB against GitHub's 10 GB), evicting the shared entries, while
 * main never wrote one: every e2e shard downloaded browsers and apt packages again. These checks keep the e2e
 * shards and the playwright-browsers action restore-only, with the key that ci-cache-warm.yml fills on main.
 *
 * @covers GATE-39
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { name?: string; uses?: string; if?: string; with?: Record<string, string> };
type Doc = {
  on?: { push?: { branches?: string[] } };
  jobs?: Record<string, { steps?: Step[]; strategy?: { matrix?: { browsers?: string[] } } }>;
  runs?: { steps?: Step[] };
};
// Bun parses YAML natively, as in ci-pr-jobs.test.ts.
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const CI = read(".github/workflows/ci.yml");
const ACTION = read(".github/actions/playwright-browsers/action.yml");
const WARM = read(".github/workflows/ci-cache-warm.yml");

/** What breaks the rule "written on main, read everywhere"; empty when it holds. */
function cacheGaps(ci: string, action: string, warm: string): string[] {
  const gaps: string[] = [];
  const e2e: Step[] = parse(ci).jobs?.e2e?.steps ?? [];
  const restore = e2e.find((s) => s.name === "Restore the Playwright browsers");
  if (!restore?.uses?.startsWith("actions/cache/restore@")) gaps.push("e2e: the browser cache is not restore-only");
  const path = restore?.with?.path ?? "";
  if (!path.includes("~/apt-playwright") || !path.includes("~/.cache/ms-playwright")) gaps.push("e2e: the browser cache misses the .deb or the browsers");
  if (!String(restore?.with?.key ?? "").startsWith("playwright-v2-${{ runner.arch }}-${{ steps.runner-image.outputs.id }}-chromium-webkit-")) gaps.push("e2e: the key is not the one the warm job fills");
  for (const s of e2e) {
    if (/actions\/cache(\/save)?@/.test(s.uses ?? "") && /playwright/.test(JSON.stringify(s.with ?? {}))) gaps.push(`e2e: ${s.name} saves the browser set from a PR or the queue`);
  }
  const steps: Step[] = parse(action).runs?.steps ?? [];
  for (const s of steps) {
    if (/^actions\/cache@/.test(s.uses ?? "")) gaps.push(`action: ${s.name} restores and saves`);
    if (/^actions\/cache\/save@/.test(s.uses ?? "") && !String(s.if ?? "").includes("inputs.save == 'true'")) gaps.push(`action: ${s.name} saves without save: 'true'`);
  }
  const doc = parse(warm);
  if (JSON.stringify(doc.on?.push?.branches) !== '["main"]') gaps.push("warm: not on push to main");
  const warmStep = (doc.jobs?.playwright?.steps ?? []).find((s) => s.uses === "./.github/actions/playwright-browsers");
  if (warmStep?.with?.save !== "true") gaps.push("warm: does not save");
  const browsers: string[] = doc.jobs?.playwright?.strategy?.matrix?.browsers ?? [];
  for (const b of ["chromium", "chromium webkit"]) if (!browsers.includes(b)) gaps.push(`warm: no ${b} set`);
  return gaps;
}

describe("the Playwright set is written on main and read everywhere", () => {
  it("e2e and the action only restore, the warm job on main saves", () => {
    expect(cacheGaps(CI, ACTION, WARM)).toEqual([]);
  });

  it("mutation: e2e back to actions/cache (saves from the PR), red", () => {
    const m = CI.replace(/(- name: Restore the Playwright browsers\n(?:.*\n){0,3}?\s+uses: )actions\/cache\/restore@v4/, "$1actions/cache@v4");
    expect(m).not.toBe(CI);
    expect(cacheGaps(m, ACTION, WARM)).toContain("e2e: the browser cache is not restore-only");
  });

  it("mutation: the action saves without save: 'true', red", () => {
    const m = ACTION.replace("inputs.save == 'true' && ", "");
    expect(m).not.toBe(ACTION);
    expect(cacheGaps(CI, m, WARM)).toContain("action: Save browsers and system packages (main only) saves without save: 'true'");
  });

  it("mutation: e2e reads a key nobody writes, red", () => {
    const m = CI.replace("key: playwright-v2-${{ runner.arch }}-${{ steps.runner-image.outputs.id }}-chromium-webkit-", "key: ms-playwright-${{ runner.os }}-");
    expect(m).not.toBe(CI);
    expect(cacheGaps(m, ACTION, WARM)).toContain("e2e: the key is not the one the warm job fills");
  });

  it("mutation: the warm job loses the webkit set, red", () => {
    const m = WARM.replace("browsers: [chromium, chromium webkit]", "browsers: [chromium]");
    expect(m).not.toBe(WARM);
    expect(cacheGaps(CI, ACTION, m)).toContain("warm: no chromium webkit set");
  });
});
