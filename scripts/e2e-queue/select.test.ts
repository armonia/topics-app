/**
 * @covers GATE-48
 *
 * The selection that could one day remove specs from the merge queue. Every
 * test here is a hole that was found or thought of: it goes red if the selector
 * starts skipping again where it must run the whole suite.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { EXPECTED_REPORTS, main, mergeObservations, observe, summarize } from "./observe.ts";
import { drawnTestIds, gitTree, mainBase, selectForRange, selectQueueSpecs, type Change, type QueueSelection, type Tree } from "./select.ts";

const tree = (files: Record<string, string>): Tree => ({ files: Object.keys(files), read: (p) => files[p] ?? null });
const C = "client/src/components";
const E = "tests/e2e";

const BASE_FILES: Record<string, string> = {
  [`${C}/Board/Chip.tsx`]: '<b data-testid="board-queue-chip" />',
  [`${C}/Board/Card.tsx`]: 'import { Chip } from "./Chip";\nimport { fmt } from "./format";\n<div data-testid="board-task-card" />',
  [`${C}/Board/format.ts`]: "export const fmt = 1;",
  [`${C}/Board/Forward.tsx`]: "<i data-testid={testId} />",
  [`${C}/Board/Row.tsx`]: 'import "./Forward";\n<Forward testId="board-forwarded-row" />',
  [`${C}/Board/Lonely.tsx`]: "export const nothing = 1;",
  "client/src/App.tsx": 'import "./components/Board/Card";',
  [`${E}/helpers/board.ts`]: 'export const chip = "board-queue-chip";',
  [`${E}/chip.spec.ts`]: 'getByTestId("board-queue-chip")',
  [`${E}/via-helper.spec.ts`]: 'import { chip } from "./helpers/board";',
  [`${E}/card.spec.ts`]: 'getByTestId("board-task-card")',
  [`${E}/forwarded.spec.ts`]: 'getByTestId("board-forwarded-row")',
  [`${E}/roles-only.spec.ts`]: 'page.getByRole("tree")',
  [`${E}/sidebar.spec.ts`]: 'getByTestId("board-task-card")',
  [`${E}/other.spec.ts`]: 'getByTestId("board-forwarded-row")',
};

const pick = (changes: Change[], head = BASE_FILES, base = BASE_FILES): QueueSelection => selectQueueSpecs(changes, tree(head), tree(base));
const m = (path: string): Change => ({ status: "M", path });
const specsOf = (s: QueueSelection) => (s.kind === "reduced" ? s.specs.map((f) => f.slice(E.length + 1)) : s.reason);

describe("in doubt, the whole suite", () => {
  for (const path of [
    "server/routes/tasks.ts",
    "server.ts",
    "shared/types.ts",
    "relay/src/index.ts",
    "package.json",
    "bun.lock",
    "playwright.config.ts",
    ".github/workflows/ci.yml",
    ".github/actions/prepare-turn-host/action.yml",
    "native/turn-host/src/main.rs",
    "client/src/index.css",
    "client/src/hooks/useMobile.ts",
    "client/src/lib/i18n.ts",
    "client/src/state/store.ts",
    "public/icon.svg",
    `${E}/helpers/board.ts`,
    `${E}/global-setup.ts`,
    "tests/fixtures/x.json",
    "scripts/build-client.ts",
    "a-new-folder/file.ts",
  ]) {
    test(path, () => {
      expect(pick([m("docs/a.md"), m(path)]).kind).toBe("full");
    });
  }

  test("no changed file known", () => {
    expect(pick([]).kind).toBe("full");
  });

  test("a deleted component", () => {
    expect(pick([{ status: "D", path: `${C}/Board/Chip.tsx` }]).kind).toBe("full");
  });

  test("a component nothing links to a spec", () => {
    expect(pick([m(`${C}/Board/Lonely.tsx`)]).kind).toBe("full");
  });

  test("a component of the app shell, whatever testid it draws", () => {
    const head = { ...BASE_FILES, [`${C}/Layout/Bar.tsx`]: '<div data-testid="board-task-card" />' };
    expect(pick([m(`${C}/Layout/Bar.tsx`)], head, head).kind).toBe("full");
  });

  test("a container of eight components", () => {
    const parts = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`${C}/Board/P${i}.tsx`, ""]));
    const pane = `${Array.from({ length: 8 }, (_, i) => `import "./P${i}";`).join("\n")}\n<div data-testid="board-task-card" />`;
    const head = { ...BASE_FILES, ...parts, [`${C}/Board/Pane.tsx`]: pane };
    expect(pick([m(`${C}/Board/Pane.tsx`)], head, head).kind).toBe("full");
  });

  // The holes the replay on the queue runs of 17-30/12/2026 found, on the tree as it is now.
  test("the chat pane, the tab bar and a pane group of this repository", () => {
    const real = gitTree("HEAD", join(import.meta.dir, "../.."));
    for (const file of [`${C}/Chat/ChatPane.tsx`, `${C}/Layout/PaneTabBar.tsx`, `${C}/Layout/StandaloneChatGroup.tsx`]) {
      expect(real.read(file), file).not.toBeNull();
      expect(selectQueueSpecs([m(file)], real, real).kind, file).toBe("full");
    }
  });
});

describe("a group stacked on another still queued", () => {
  test("is selected from where it left main, so the change ahead of it counts", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-stack-"));
    const dir = join(root, "work");
    const sh = (cwd: string, ...args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv() });
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return p.stdout.toString().trim();
    };
    const commit = (path: string) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), "x\n");
      sh(dir, "add", "-A");
      sh(dir, "commit", "-qm", path);
      return sh(dir, "rev-parse", "HEAD");
    };
    try {
      sh(root, "init", "-q", "--bare", "-b", "main", "origin.git");
      sh(root, "clone", "-q", "origin.git", "work");
      const main = commit("docs/a.md");
      sh(dir, "push", "-q", "origin", "HEAD:main");
      const ahead = commit("server/ahead.ts");
      const head = commit("docs/mine.md");
      sh(dir, "push", "-q", "origin", "HEAD:refs/heads/queue");
      expect(selectForRange(ahead, head, dir).kind).toBe("reduced");
      expect(mainBase(head, dir)).toBe(main);
      expect(selectForRange(mainBase(head, dir)!, head, dir).kind).toBe("full");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("what a reduced run keeps", () => {
  test("documentation and unit tests: the smoke and the specs no change can be traced to", () => {
    const s = pick([m("docs/a.md"), m("server/x.test.ts"), m("tests/unit/y.test.ts")]);
    expect(specsOf(s)).toEqual(["roles-only.spec.ts", "sidebar.spec.ts"]);
  });

  test("a changed spec runs", () => {
    expect(specsOf(pick([m(`${E}/other.spec.ts`)]))).toContain("other.spec.ts");
  });

  test("a component: the specs naming its testid, through a helper too, and those of whoever renders it", () => {
    const got = specsOf(pick([m(`${C}/Board/Chip.tsx`)]));
    for (const spec of ["chip.spec.ts", "via-helper.spec.ts", "card.spec.ts", "roles-only.spec.ts"]) expect(got).toContain(spec);
    expect(got).not.toContain("other.spec.ts");
  });

  test("a testid the change removes still selects its specs", () => {
    // Moved, not gone: the spec still names a testid of the client, so only the base of the changed file links it.
    const head = { ...BASE_FILES, [`${C}/Board/Chip.tsx`]: '<b data-testid="board-new-name" />', [`${C}/Board/Moved.tsx`]: '<b data-testid="board-queue-chip" />' };
    expect(specsOf(pick([m(`${C}/Board/Chip.tsx`)], head))).toContain("chip.spec.ts");
  });

  test("a module that draws nothing is measured through its importer", () => {
    expect(specsOf(pick([m(`${C}/Board/format.ts`)]))).toContain("card.spec.ts");
  });

  test("a forwarded testid is read where it is given", () => {
    expect(specsOf(pick([m(`${C}/Board/Forward.tsx`)]))).toContain("forwarded.spec.ts");
  });
});

describe("drawnTestIds", () => {
  test("literals, ternaries, template prefixes", () => {
    const found = drawnTestIds('<a data-testid={on ? "row-open" : "row-closed"} /><b data-testid={`pane-add-${kind}`} />');
    expect(found.ids.sort()).toEqual(["pane-add-", "row-closed", "row-open"]);
    expect(found.opaque).toBe(false);
  });

  test("a value the file does not spell is opaque", () => {
    for (const source of ["<a data-testid={props.id} />", "<a data-testid={`${kind}-row`} />", '<a data-testid={id ?? "row-open"} />']) {
      expect(drawnTestIds(source).opaque, source).toBe(true);
    }
  });
});

describe("the observation", () => {
  const report = (file: string, status: string) => ({
    suites: [{ title: file, file, suites: [{ title: "group", specs: [{ title: "case", tests: [{ projectName: "chromium", status, results: [{ duration: 2000 }] }] }] }] }],
  });
  const selection: QueueSelection = { kind: "reduced", specs: [`${E}/a.spec.ts`], skipped: [`${E}/b.spec.ts`, `${E}/c.spec.ts`], reasons: {} };
  const meta = { run: "u/1", sha: "s", at: "2026-12-30T00:00:00Z" };

  test("names a red test of a skipped spec, not a red one that would have run", () => {
    const o = observe(selection, [report("a.spec.ts", "unexpected"), report("b.spec.ts", "unexpected"), report("c.spec.ts", "flaky")], meta);
    expect(o.redSkipped).toEqual([{ file: "b.spec.ts", title: "group › case", project: "chromium" }]);
    expect(o.flakySkipped.map((r) => r.file)).toEqual(["c.spec.ts"]);
    expect([o.tests, o.skippedTests, o.skippedSeconds]).toEqual([3, 2, 4]);
    expect(summarize([o])).toContain("runs with a red test among the skipped: 1");
  });

  test("a full selection skips nothing", () => {
    const o = observe({ kind: "full", reason: "server" }, [report("b.spec.ts", "unexpected")], meta);
    expect([o.skippedTests, o.redSkipped.length, o.reason]).toEqual([0, 0, "server"]);
  });

  test("a run missing reports does not count as observed", () => {
    expect(summarize([observe(selection, [report("b.spec.ts", "expected")], meta)])).toContain(`with all ${EXPECTED_REPORTS} reports: 0`);
  });

  test("merge reads records only, whatever else sits in the events folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "queue-merge-"));
    try {
      writeFileSync(join(dir, "record.json"), JSON.stringify([observe(selection, [], meta)]));
      writeFileSync(join(dir, "other.json"), '{"suites":[]}');
      writeFileSync(join(dir, "broken.json"), "{");
      const state = join(dir, "state", "e2e-selection.json");
      expect(main(["merge", "--state", state, "--events", dir])).toBe(0);
      expect(JSON.parse(readFileSync(state, "utf8"))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merge keeps one record per run", () => {
    const o = observe(selection, [], meta);
    expect(mergeObservations([o], [o, { ...o, run: "u/2" }])).toHaveLength(2);
  });
});

describe("ci.yml: observing is on, selecting is off", () => {
  const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8");
  type Step = { name?: string; id?: string; if?: string; run?: string; "continue-on-error"?: boolean };
  const doc = Bun.YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[]; steps?: Step[] }> };
  const step = (job: string, pick: (s: Step) => boolean) => doc.jobs[job]!.steps!.find(pick)!;

  /** The plan script of prepare-e2e, run with bun and git stubbed; returns what it asked the planner. */
  function plan(event: string, variable: string): string {
    const run = step("prepare-e2e", (s) => s.id === "plan").run!.replace(/\$\{\{[^}]*event_name[^}]*\}\}/g, event).replace(/\$\{\{[^}]*\}\}/g, "x");
    const dir = mkdtempSync(join(tmpdir(), "queue-plan-"));
    try {
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "scripts/ci-state-file.sh"), "true\n");
      const stubs = `git() { :; }; npx() { :; }; bun() { echo "bun $*"; case "$2" in scripts/e2e-queue/select.ts|scripts/ci-impact.ts) echo '{}' > only.json;; esac; }`;
      const p = Bun.spawnSync(["bash", "-e", "-c", `${stubs}\n${run}`], {
        cwd: dir,
        env: { ...process.env, E2E_QUEUE_SELECT: variable, GITHUB_OUTPUT: join(dir, "out") },
      });
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return p.stdout.toString().split("\n").find((l) => l.startsWith("bun run scripts/e2e-plan-shards.ts"))!;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("switch off: a merge group plans the whole tier", () => {
    expect(plan("merge_group", "")).not.toContain("--only");
    expect(plan("merge_group", "0")).not.toContain("--only");
  });

  test("switch on: only a merge group takes the selection, never a push to main", () => {
    expect(plan("merge_group", "1")).toContain("--only only.json");
    expect(plan("push", "1")).not.toContain("--only");
  });

  test("switch on: main does not inherit the green of a queue that may have skipped", () => {
    expect(step("changes", (s) => s.id === "queue").if).toContain("vars.E2E_QUEUE_SELECT != '1'");
  });

  test("the observation runs on every merge group, red ones included, and decides nothing", () => {
    const observing = step("e2e-shadow", (s) => s.name === "Observe what the queue selection would have skipped");
    expect(observing.if).toContain("always()");
    expect(observing.if).toContain("github.event_name == 'merge_group'");
    expect(observing["continue-on-error"]).toBe(true);
    expect(observing.run).toContain("e2e-queue/observe.ts record");
    for (const job of Object.values(doc.jobs)) expect([job.needs ?? []].flat()).not.toContain("e2e-shadow");
  });
});
