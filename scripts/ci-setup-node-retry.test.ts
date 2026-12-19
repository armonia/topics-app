/**
 * @covers GATE-40
 */
// On 18-19/12 `actions/setup-node` hung downloading Node in two merge groups (#4327, #4218) until the
// job hit its 20 minute ceiling; each failure dropped the PR from the queue and re-ran the groups
// behind it. Every setup-node step of ci.yml must time out within 5 minutes and be retried once.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Step = { id?: string; name?: string; if?: string; uses?: string; "timeout-minutes"?: number; "continue-on-error"?: boolean };
type Doc = { jobs: Record<string, { steps?: Step[] }> };

const TEXT = readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);

/** One line per setup-node step of `text` without a short timeout or without a retry right after it. */
function setupNodeGaps(text: string): string[] {
  const gaps: string[] = [];
  for (const [job, { steps = [] }] of Object.entries(parse(text).jobs)) {
    steps.forEach((st, i) => {
      if (!st.uses?.startsWith("actions/setup-node@")) return;
      const label = `${job}: ${st.name ?? st.uses}`;
      const minutes = st["timeout-minutes"];
      if (typeof minutes !== "number" || minutes > 5) gaps.push(`${label} has no timeout of at most 5 minutes`);
      const retryOf = /^\$\{\{\s*steps\.([\w-]+)\.outcome == 'failure'\s*\}\}$/.exec(st.if ?? "")?.[1];
      if (retryOf) {
        if (steps[i - 1]?.id !== retryOf) gaps.push(`${label} retries a step that is not the one before it`);
        return;
      }
      const next = steps[i + 1];
      if (!st.id || st["continue-on-error"] !== true) gaps.push(`${label} has no id or lets its failure stop the job`);
      if (!next?.uses?.startsWith("actions/setup-node@") || next.if?.replace(/\s+/g, " ") !== `\${{ steps.${st.id}.outcome == 'failure' }}`) gaps.push(`${label} has no retry`);
    });
  }
  return gaps;
}

describe("every Setup Node of ci.yml fails fast and is retried once", () => {
  test("ci.yml", () => {
    expect(TEXT.match(/uses: actions\/setup-node@/g)?.length ?? 0).toBeGreaterThan(0);
    expect(setupNodeGaps(TEXT)).toEqual([]);
  });

  test("mutation: a setup-node step without its timeout, red", () => {
    const m = TEXT.replace(/(- name: Setup Node \(node-pty native bridge used by server tests\)\n\s+id: setup-node\n\s+continue-on-error: true\n)\s+timeout-minutes: 4\n/, "$1");
    expect(m).not.toBe(TEXT);
    expect(setupNodeGaps(m).some((g) => g.endsWith("has no timeout of at most 5 minutes"))).toBe(true);
  });

  test("mutation: a setup-node step without its retry, red", () => {
    const m = TEXT.replace(/\n\s+- name: Setup Node \(the spec-flow CLI runs on node\) \(retry\)\n(?:\s{8}.*\n)+?\s{10}node-version: 20\n/, "\n");
    expect(m).not.toBe(TEXT);
    expect(setupNodeGaps(m)).toContain("living-doc: Setup Node (the spec-flow CLI runs on node) has no retry");
  });
});
