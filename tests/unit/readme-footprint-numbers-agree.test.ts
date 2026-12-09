/**
 * @covers BENCH-05
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** The three headline numbers the root README and bench/README must state identically. */
function figures(text: string) {
  return {
    range: /(\d+)–(\d+) MB/.exec(text.slice(text.indexOf("22 projects")))?.slice(1, 3).join("–"),
    perProject: text.includes("+0.07 MB"),
    sessions: text.includes("162 MB") && text.includes("5.6 s"),
  };
}

describe("README footprint numbers", () => {
  test("root README and bench/README quote the same whole-app range", () => {
    const root = read("README.md");
    const bench = read("bench/README.md");
    const rootRange = /sits at (\d+–\d+) MB/.exec(root)?.[1];
    const benchRange = /Topics \| — \| — \| (\d+–\d+) MB/.exec(bench)?.[1];
    expect(rootRange).toBeDefined();
    expect(rootRange).toBe(benchRange);
    expect(figures(root).perProject && figures(bench).perProject).toBe(true);
    expect(figures(root).sessions && figures(bench).sessions).toBe(true);
  });
});
