/**
 * The move to review runs spec-flow's own `check-work-ref` in the card's worktree.
 *
 * @covers KANBAN-WORK-REF-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { specFlowCli, workRefRefusal } from "./work-ref-gate";

const sh = (cwd: string, cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd });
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

describe("the gate fails open", () => {
  test("no base to read against: no refusal", async () => {
    expect(await workRefRefusal("/nowhere", { base: async () => null, check: async () => ({ code: 1, output: "x" }) })).toBeNull();
  });
  test("spec-flow blind (exit 2) or not runnable: no refusal", async () => {
    expect(await workRefRefusal("/x", { base: async () => "main", check: async () => ({ code: 2, output: "blind" }) })).toBeNull();
    expect(await workRefRefusal("/x", { base: async () => "main", check: async () => null })).toBeNull();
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
