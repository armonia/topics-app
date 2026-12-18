/** @covers CARD-EVIDENCE-01 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fetchCardEvidence } from "./ci-card-evidence";

describe("fetchCardEvidence", () => {
  test("copies the pictures and clips of the run's artifact to the card folder", async () => {
    const out = mkdtempSync(join(tmpdir(), "cev-out-"));
    const calls: string[][] = [];
    const run = async (argv: string[]) => {
      calls.push(argv);
      if (argv[2] === "list") return { code: 0, out: "42\n" };
      const dir = argv[argv.indexOf("-D") + 1]!;
      mkdirSync(join(dir, "card-evidence-1"), { recursive: true });
      writeFileSync(join(dir, "card-evidence-1", "after-1440.png"), "x");
      writeFileSync(join(dir, "card-evidence-1", "clip.webm"), "x");
      writeFileSync(join(dir, "card-evidence-1", "notes.txt"), "x");
      return { code: 0, out: "" };
    };
    const files = await fetchCardEvidence({ cwd: "/r", sha: "abc", outDir: join(out, "o"), run });
    expect(files.map((f) => f.split("/").pop())).toEqual(["after-1440.png", "clip.webm"]);
    expect(files.every(existsSync)).toBe(true);
    expect(calls[1]).toContain("card-evidence-*");
  });

  test("the same test's files from two shards land once; same names in two folders both land", async () => {
    const out = mkdtempSync(join(tmpdir(), "cev-out-"));
    const run = async (argv: string[]) => {
      if (argv[2] === "list") return { code: 0, out: "42\n" };
      const dir = argv[argv.indexOf("-D") + 1]!;
      for (const shard of ["card-evidence-0", "card-evidence-3"]) {
        for (const sub of ["after-1440", "after-375"]) {
          mkdirSync(join(dir, shard, "chat-row-chromium", sub), { recursive: true });
          writeFileSync(join(dir, shard, "chat-row-chromium", sub, "shot.png"), "x");
        }
      }
      return { code: 0, out: "" };
    };
    const files = await fetchCardEvidence({ cwd: "/r", sha: "abc", outDir: join(out, "o"), run });
    expect(files.map((f) => f.split("/").pop())).toEqual(["shot.png", "after-375-shot.png"]);
  });

  test("no run or no artifact answers an empty list", async () => {
    expect(await fetchCardEvidence({ cwd: "/r", sha: "abc", outDir: "/nope", run: async () => ({ code: 1, out: "" }) })).toEqual([]);
  });
});
