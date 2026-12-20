/** @covers CARD-EVIDENCE-01, PREVIEW-CI-SHOT-01 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { fetchCardEvidence, pickEvidencePreview } from "./ci-card-evidence";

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
    expect(files.map((f) => basename(f))).toEqual(["after-1440.png", "clip.webm"]);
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
    expect(files.map((f) => basename(f))).toEqual(["shot.png", "after-375-shot.png"]);
  });

  test("no run or no artifact answers an empty list", async () => {
    expect(await fetchCardEvidence({ cwd: "/r", sha: "abc", outDir: "/nope", run: async () => ({ code: 1, out: "" }) })).toEqual([]);
  });
});

describe("attachCardEvidence at the pre-review commit", () => {
  test("uses the commit and checkout it is given, not the card's delivery commit, and comments the files", async () => {
    const prev = process.env.APP_DATA_DIR;
    process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), "cev-home-"));
    try {
      const { attachCardEvidence } = await import("./ci-card-evidence");
      const seen: string[][] = [];
      const run = async (argv: string[]) => {
        seen.push(argv);
        if (argv[0] === "git") return { code: 0, out: "client/src/components/Board/Card.tsx\n" };
        if (argv[2] === "list") return { code: 0, out: "7\n" };
        const dir = argv[argv.indexOf("-D") + 1]!;
        mkdirSync(join(dir, "card-evidence-0", "board-card"), { recursive: true });
        writeFileSync(join(dir, "card-evidence-0", "board-card", "shot.png"), "x");
        return { code: 0, out: "" };
      };
      const comments: { media?: string[] }[] = [];
      const patches: { previewImage?: string }[] = [];
      const svc = { get: () => undefined, addComment: (c: { media?: string[] }) => { comments.push(c); }, update: (u: { patch: { previewImage?: string } }) => { patches.push(u.patch); } } as never;
      await attachCardEvidence({ svc, taskId: "t1", run, at: { sha: "deadbeefcafe0000", cwd: "/repo" } });
      expect(seen.find((a) => a[0] === "gh")).toContain("deadbeefcafe0000");
      expect(patches).toHaveLength(1);
      expect(patches[0]!.previewImage).toContain("shot.png");
      expect(comments).toHaveLength(1);
      expect(comments[0]!.media).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = prev;
    }
  });
});

describe("pickEvidencePreview", () => {
  test("a card touching only Board components gets a board shot, not an unrelated one", () => {
    const shots = ["a/sidebar-row/after-1440.png", "a/board-card-stop/after-375.png", "a/board-card-stop/after-1440.png"];
    expect(pickEvidencePreview(shots, ["client/src/components/Board/Card.tsx"])).toBe("a/board-card-stop/after-1440.png");
  });
  test("no shot of the touched surface gives null, never the first picture", () => {
    expect(pickEvidencePreview(["a/sidebar-row/x.png"], ["client/src/components/Board/Card.tsx"])).toBeNull();
    expect(pickEvidencePreview(["a/board/x.png"], ["server/x.ts"])).toBeNull();
  });
});
