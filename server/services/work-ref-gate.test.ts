/**
 * The move to review runs spec-flow's own `check-work-ref` in the card's worktree.
 *
 * @covers KANBAN-WORK-REF-01
 */
import { spyOn, afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { defaultCheck, specFlowCli, workRefRefusal, workRefRefusalForBranch } from "./work-ref-gate";

const sh = (cwd: string, cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

describe("the work-ref gate on a real branch", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "work-ref-"));
    mkdirSync(join(dir, "openspec", "specs", "demo"), { recursive: true });
    mkdirSync(join(dir, "openspec", "changes", "add-thing"), { recursive: true });
    writeFileSync(join(dir, "openspec", "specs", "demo", "spec.md"), "# Demo\n\n### Requirement: DEMO-01 — A thing\n\nIt SHALL be.\n");
    writeFileSync(join(dir, "openspec", "changes", "add-thing", "proposal.md"), "# add-thing\n");
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "jobs:\n  gates:\n    steps:\n      - run: spec-flow check-work-ref --base x\n");
    sh(dir, "git init -q -b main && git config user.email a@b.c && git config user.name t && git add -A && git commit -q -m base");
    sh(dir, "git checkout -q -b card");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("spec-flow is installed with the server", () => {
    expect(specFlowCli()).not.toBeNull();
  });

  test("a branch with no trailer is refused, and the reason names Req: and Change:", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    sh(dir, "git add a.txt && git commit -q -m 'work without a reference'");
    const refusal = await workRefRefusal(dir);
    expect(refusal).not.toBeNull();
    expect(refusal!).toContain("Req:");
    expect(refusal!).toContain("Change:");
    expect(refusal!).toContain("--allow-empty");
    expect(refusal!).toContain("THEN set status='review'");
  });

  test("a reference that does not exist is refused, with the nearest ones", async () => {
    sh(dir, "git commit -q --allow-empty -m 'declare' -m 'Req: DEMO-02'");
    const refusal = await workRefRefusal(dir);
    expect(refusal).not.toBeNull();
    expect(refusal!).toContain("DEMO-02");
    expect(refusal!).toContain("DEMO-01");
  });

  test("a trailer that resolves is accepted, an empty commit included", async () => {
    sh(dir, "git reset -q --hard HEAD~1 && git commit -q --allow-empty -m 'declare' -m 'Req: DEMO-01'");
    expect(await workRefRefusal(dir)).toBeNull();
  });

  test("a Change: naming a folder of openspec/changes is accepted", async () => {
    sh(dir, "git reset -q --hard HEAD~1 && git commit -q --allow-empty -m 'declare' -m 'Change: add-thing'");
    expect(await workRefRefusal(dir)).toBeNull();
  });
});

describe("a branch planted without a worktree", () => {
  test("is read in a throwaway checkout, and a project whose CI does not ask for D24 is never refused", async () => {
    const repo = mkdtempSync(join(tmpdir(), "work-ref-planted-"));
    try {
      mkdirSync(join(repo, "openspec", "specs", "demo"), { recursive: true });
      writeFileSync(join(repo, "openspec", "specs", "demo", "spec.md"), "# Demo\n\n### Requirement: DEMO-01 — A thing\n\nIt SHALL be.\n");
      sh(repo, "git init -q -b main && git config user.email a@b.c && git config user.name t && git add -A && git commit -q -m base && git checkout -q -b card");
      writeFileSync(join(repo, "a.txt"), "a");
      sh(repo, "git add a.txt && git commit -q -m 'work without a reference' && git checkout -q main");
      // No workflow runs check-work-ref: nothing is asked of this project.
      expect(await workRefRefusalForBranch(repo, "card")).toBeNull();
      // The same branch, with a project that does ask: refused.
      const refused = await workRefRefusalForBranch(repo, "card", { required: () => true });
      expect(refused).toContain("Req:");
      expect(refused).toContain("Change:");
      // Nothing is left behind.
      expect(Bun.spawnSync(["git", "worktree", "list"], { cwd: repo, env: gitEnv() }).stdout.toString().trim().split("\n")).toHaveLength(1);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});

describe("the gate fails open", () => {
  test("no base to read against: no refusal", async () => {
    expect(await workRefRefusal("/nowhere", { required: () => true, base: async () => null, check: async () => ({ code: 1, output: "x" }) })).toBeNull();
  });
  test("spec-flow blind (exit 2) or not runnable: no refusal", async () => {
    expect(await workRefRefusal("/x", { required: () => true, base: async () => "main", check: async () => ({ code: 2, output: "blind" }) })).toBeNull();
    expect(await workRefRefusal("/x", { required: () => true, base: async () => "main", check: async () => null })).toBeNull();
  });
  test("a repo without openspec/ passes: spec-flow says D24 is advisory there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "work-ref-bare-"));
    try {
      sh(dir, "git init -q -b main && git config user.email a@b.c && git config user.name t && git commit -q --allow-empty -m base && git checkout -q -b card && git commit -q --allow-empty -m work");
      expect(await workRefRefusal(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the gate warns whenever it cannot reach a verdict", () => {
  const warned = async (seams: Parameters<typeof defaultCheck>[2]) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await defaultCheck("/tmp/wt", "refs/remotes/origin/main", seams);
      return { out, msgs: warn.mock.calls.map((c) => String(c[0])) };
    } finally { warn.mockRestore(); }
  };
  const fakeRun = (r: Record<string, unknown>) => (async () => ({ exitCode: null, stdout: "", stderr: "", spawnFailed: false, timedOut: false, ...r })) as any;

  test("spec-flow binary missing: null and a warning", async () => {
    const { out, msgs } = await warned({ cli: () => null });
    expect(out).toBeNull();
    expect(msgs.some((m) => m.includes("not installed"))).toBe(true);
  });

  test("spawn failed: null and a warning", async () => {
    const { out, msgs } = await warned({ cli: () => "/x/cli.js", run: fakeRun({ spawnFailed: true }) });
    expect(out).toBeNull();
    expect(msgs.some((m) => m.includes("could not be spawned"))).toBe(true);
  });

  test("timeout: null and a warning", async () => {
    const { out, msgs } = await warned({ cli: () => "/x/cli.js", run: fakeRun({ timedOut: true }) });
    expect(out).toBeNull();
    expect(msgs.some((m) => m.includes("timed out"))).toBe(true);
  });
});
