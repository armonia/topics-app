/** @covers CARD-EVIDENCE-01, PREVIEW-CI-SHOT-01 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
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
      if (argv[argv.indexOf("-p") + 1] !== "card-evidence-*") return { code: 1, out: "no artifact" };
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
      if (argv[argv.indexOf("-p") + 1] !== "card-evidence-*") return { code: 1, out: "no artifact" };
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

/** The artifact layout of a real run: `card-evidence-*` absent (gh exits 1), `e2e-screens/<folder>/<spec>-<width>.png`. */
function realRunMock(files: string[], touched: string[], seen: string[][] = []) {
  return async (argv: string[]) => {
    seen.push(argv);
    if (argv[0] === "git") return { code: 0, out: touched.join("\n") + "\n" };
    if (argv[2] === "list") return { code: 0, out: "50585238015\n" };
    if (argv[argv.indexOf("-p") + 1] !== "e2e-screens") return { code: 1, out: "no artifact matches any of the names or patterns provided" };
    const dir = argv[argv.indexOf("-D") + 1]!;
    for (const f of files) {
      mkdirSync(join(dir, "e2e-screens", f, ".."), { recursive: true });
      writeFileSync(join(dir, "e2e-screens", f), "x");
    }
    return { code: 0, out: "" };
  };
}

describe("attachCardEvidence on a real run layout", () => {
  const many = Array.from({ length: 12 }, (_, i) => `a-spec-${String(i).padStart(2, "0")}/a-spec-${i}-1440.png`);
  const files = [...many, "visual-proof/machine-health-checks-1440.png", "e2e-screens.txt"];

  async function run(touched: string[], currentPreview?: string) {
    const prev = process.env.APP_DATA_DIR;
    process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), "cev-home-"));
    try {
      const { attachCardEvidence } = await import("./ci-card-evidence");
      const comments: { content?: string; media?: string[] }[] = [];
      const patches: { previewImage?: string }[] = [];
      const svc = {
        get: () => (currentPreview ? { task: { previewImage: currentPreview } } : undefined),
        addComment: (c: { content?: string; media?: string[] }) => { comments.push(c); },
        update: (u: { patch: { previewImage?: string } }) => { patches.push(u.patch); },
      } as never;
      await attachCardEvidence({ svc, taskId: `t-${Math.random()}`, run: realRunMock(files, touched), at: { sha: "deadbeefcafe0000", cwd: "/repo" } });
      return { comments, patches };
    } finally {
      if (prev === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = prev;
    }
  }

  test("takes the shot of the touched spec from e2e-screens even past the attach cap", async () => {
    const { comments, patches } = await run(["client/src/components/Layout/Panel.tsx", "tests/e2e/machine-health-checks.spec.ts"]);
    expect(patches).toHaveLength(1);
    expect(patches[0]!.previewImage).toContain("machine-health-checks-1440.png");
    expect(comments[0]!.media!.length).toBeLessThanOrEqual(8);
    expect(comments[0]!.media![0]).toContain("machine-health-checks-1440.png");
  });

  test("replaces the automatic example-topic preview with the CI shot", async () => {
    const { patches } = await run(["client/src/components/Layout/Panel.tsx", "tests/e2e/machine-health-checks.spec.ts"], "/x/task-previews/99bfb5b7.png");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.previewImage).toContain("machine-health-checks-1440.png");
  });

  test("with no shot of the touched surface the card says so and the preview is untouched", async () => {
    const { comments, patches } = await run(["client/src/components/Sidebar/Row.tsx"]);
    expect(patches).toHaveLength(0);
    expect(comments.some((c) => /Nessuno scatto e2e mostra la parte di app toccata/.test(c.content ?? ""))).toBe(true);
  });
});

/**
 * A sample of the real thing: the 55 files of the `e2e-screens` artifact of CI run 50585238015, the
 * files the card changed, and the real sources of the two specs it changed. A shot of an unrelated
 * spec (`providers-level-1440.png`) is in the list and its name also matches a touched component.
 */
describe("attachCardEvidence on the sample of a real run", () => {
  const fx = join(import.meta.dir, "__fixtures__", "card-evidence-run-50585238015");
  const lines = (name: string) => readFileSync(join(fx, name), "utf8").split("\n").filter(Boolean);
  const shots = lines("e2e-screens-files.txt");
  const touched = lines("touched-files.txt");

  async function runReal(currentPreview?: string) {
    const prev = process.env.APP_DATA_DIR;
    process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), "cev-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "cev-cwd-"));
    mkdirSync(join(cwd, "tests/e2e"), { recursive: true });
    for (const s of ["machine-security-view", "model-panels-providers"]) writeFileSync(join(cwd, "tests/e2e", `${s}.spec.ts`), readFileSync(join(fx, `${s}.spec.ts.txt`), "utf8"));
    try {
      const { attachCardEvidence } = await import("./ci-card-evidence");
      const comments: { content?: string; media?: string[] }[] = [];
      const patches: { previewImage?: string }[] = [];
      const svc = {
        get: () => (currentPreview ? { task: { previewImage: currentPreview } } : undefined),
        addComment: (c: { content?: string; media?: string[] }) => { comments.push(c); },
        update: (u: { patch: { previewImage?: string } }) => { patches.push(u.patch); },
      } as never;
      await attachCardEvidence({ svc, taskId: `t-${Math.random()}`, run: realRunMock(shots.filter((f) => f !== "e2e-screens.txt"), touched), at: { sha: "deadbeefcafe0000", cwd } });
      return { comments, patches };
    } finally {
      if (prev === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = prev;
    }
  }

  test("picks the shot of the spec the card wrote, not the lookalike of another spec", async () => {
    const { comments, patches } = await runReal();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.previewImage).toContain("machine-health-checks-1440.png");
    expect(comments.some((c) => /Nessuno scatto/.test(c.content ?? ""))).toBe(false);
  });

  test("an agent's own preview file is left untouched", async () => {
    const own = join(mkdtempSync(join(tmpdir(), "cev-own-")), "agent-shot.png");
    writeFileSync(own, "png");
    const { patches } = await runReal(own);
    expect(patches).toHaveLength(0);
  });

  test("the automatic example-topic preview is replaced", async () => {
    const { patches } = await runReal("/x/task-previews/99bfb5b7.png");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.previewImage).toContain("machine-health-checks-1440.png");
  });
});

describe("attachCardEvidence on a redelivery", () => {
  const taskId = "t-redelivery";
  const spec = "tests/e2e/machine-health-checks.spec.ts";

  /** `previewAt` gives the card's current preview, as path segments under the topics home. */
  async function redeliver(previewAt: string[], ciShots = ["visual-proof/machine-health-checks-1440.png"]) {
    const prev = process.env.TOPICS_HOME;
    const home = mkdtempSync(join(tmpdir(), "cev-home-"));
    process.env.TOPICS_HOME = home;
    try {
      const current = join(home, ...previewAt);
      mkdirSync(join(current, ".."), { recursive: true });
      writeFileSync(current, "old");
      const { attachCardEvidence } = await import("./ci-card-evidence");
      const comments: { content?: string }[] = [];
      const patches: { previewImage?: string }[] = [];
      const svc = {
        get: () => ({ task: { previewImage: current } }),
        addComment: (c: { content?: string }) => { comments.push(c); },
        update: (u: { patch: { previewImage?: string } }) => { patches.push(u.patch); },
      } as never;
      await attachCardEvidence({ svc, taskId, run: realRunMock(ciShots, ["client/src/components/Layout/Panel.tsx", spec]), at: { sha: "deadbeefcafe0000", cwd: "/repo" } });
      return { comments, patches };
    } finally {
      if (prev === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = prev;
    }
  }

  const earlierShot = ["media", "ci-evidence", taskId, "0123456789ab", "old-1440.png"];

  test("the CI shot of an earlier commit is replaced by the new one", async () => {
    const { patches } = await redeliver(earlierShot);
    expect(patches).toHaveLength(1);
    expect(patches[0]!.previewImage).toContain(join(taskId, "deadbeefcafe", "machine-health-checks-1440.png"));
  });

  test("a preview an agent put on the card is kept", async () => {
    const { patches } = await redeliver(["media", "agent-shot.png"]);
    expect(patches).toHaveLength(0);
  });

  test("with no relevant new shot the card says the preview is from an earlier commit", async () => {
    for (const ciShots of [["a-spec/a-spec-1440.png"], []]) {
      const { comments, patches } = await redeliver(earlierShot, ciShots);
      expect(patches).toHaveLength(0);
      expect(comments.filter((c) => /è di un commit precedente/.test(c.content ?? ""))).toHaveLength(1);
    }
  });
});

describe("pickEvidencePreview", () => {
  test("a card touching only Board components gets a board shot, not an unrelated one", () => {
    const shots = ["a/sidebar-row/after-1440.png", "a/board-card-stop/after-375.png", "a/board-card-stop/after-1440.png"];
    expect(pickEvidencePreview(shots, ["client/src/components/Board/Card.tsx"])).toBe("a/board-card-stop/after-1440.png");
  });
  test("a touched spec names the shot", () => {
    expect(pickEvidencePreview(["x/visual-proof/machine-health-checks-1440.png", "x/other-1440.png"], ["client/src/lib/x.ts", "tests/e2e/machine-health-checks.spec.ts"])).toBe("x/visual-proof/machine-health-checks-1440.png");
  });
  test("no shot of the touched surface gives null, never the first picture", () => {
    expect(pickEvidencePreview(["a/sidebar-row/x.png"], ["client/src/components/Board/Card.tsx"])).toBeNull();
    expect(pickEvidencePreview(["a/board/x.png"], ["server/x.ts"])).toBeNull();
  });
  test("a related spec's own shot beats a component-name match from another spec", () => {
    const shots = ["model-panels-providers/providers-level-1440.png", "visual-proof/machine-health-checks-375.png", "visual-proof/machine-health-checks-1440.png"];
    const specs = [{ file: "tests/e2e/machine-health-checks.spec.ts", text: "path: `test-results/visual-proof/machine-health-checks-${w}.png`", rank: 1 }];
    expect(pickEvidencePreview(shots, ["client/src/components/Settings/ProvidersLevel.tsx"], specs)).toBe("visual-proof/machine-health-checks-1440.png");
  });
  test("related specs whose shots are absent give null, not a lookalike", () => {
    const specs = [{ file: "tests/e2e/other.spec.ts", text: "nothing here", rank: 1 }];
    expect(pickEvidencePreview(["model-panels-providers/providers-level-1440.png"], ["client/src/components/Settings/ProvidersLevel.tsx"], specs)).toBeNull();
  });
  test("a shot name the card's spec composes beats a whole name of a lower-ranked spec", () => {
    const shots = ["visual-proof/composer-label-1440.png", "visual-proof/file-hover-text-light-375.png", "visual-proof/file-hover-text-light-1440.png"];
    const specs = [
      { file: "tests/e2e/chat-file-hover.spec.ts", text: "await shoot(page, `file-hover-${name}-${theme}`, card(page), open);", rank: 1 },
      { file: "tests/e2e/permission-policy.spec.ts", text: 'await proofShots(page, "composer-label");', rank: 3 },
    ];
    expect(pickEvidencePreview(shots, ["client/src/components/Chat/FileCard.tsx"], specs)).toBe("visual-proof/file-hover-text-light-1440.png");
  });
  test("a composed path matches, width in the middle included", () => {
    const specs = [{ file: "tests/e2e/a.spec.ts", text: "path: `test-results/visual-proof/native-first-page-${width}-${scheme}.png`", rank: 1 }];
    expect(pickEvidencePreview(["visual-proof/native-first-page-1440-dark.png"], ["client/src/A.tsx"], specs)).toBe("visual-proof/native-first-page-1440-dark.png");
  });
  test("a name that is nearly all variable matches nothing", () => {
    const specs = [{ file: "tests/e2e/a.spec.ts", text: "shoot(page, `${name}-${theme}`); shoot(page, `tab-${id}`)", rank: 1 }];
    expect(pickEvidencePreview(["visual-proof/composer-label-1440.png", "visual-proof/tab-stop-1440.png"], ["client/src/A.tsx"], specs)).toBeNull();
  });
  test("the card's spec without shots does not fall back on a spec the card did not touch", () => {
    const specs = [
      { file: "tests/e2e/chat-file-hover.spec.ts", text: "no shot here", rank: 1 },
      { file: "tests/e2e/permission-policy.spec.ts", text: 'await proofShots(page, "composer-label");', rank: 3 },
    ];
    const touched = ["client/src/components/Chat/FileCard.tsx", "tests/e2e/chat-file-hover.spec.ts"];
    expect(pickEvidencePreview(["visual-proof/composer-label-1440.png"], touched, specs)).toBeNull();
  });
});
