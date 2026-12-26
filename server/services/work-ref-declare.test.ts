/**
 * A planted branch with no trailer that touches ONE requirement or change gets
 * its trailer from the board; anything else goes back with the candidates.
 *
 * @covers KANBAN-WORK-REF-01
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { workRefOrDeclare } from "./work-ref-declare";
import { workRefRefusalForBranch } from "./work-ref-gate";

let repo = "";
const sh = (cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd: repo, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const spec = (one: string, two: string) =>
  `# Demo\n\n### Requirement: DEMO-01 — A thing\n\n${one}\n\n#### Scenario: a\n- **THEN** a\n\n### Requirement: DEMO-02 — Another\n\n${two}\n`;
/** Commits everything on the card branch, goes back to main: the branch is planted, checked out nowhere. */
const deliver = (files: Record<string, string>, message = "work without a reference") => {
  sh("git checkout -q card 2>/dev/null || git checkout -q -b card");
  for (const [path, text] of Object.entries(files)) put(path, text);
  sh(`git add -A && git commit -q -m '${message}' && git checkout -q main`);
};
const run = () => workRefOrDeclare(repo, "card", { required: () => true });
const tip = () => sh("git rev-parse card");
const lastMessage = () => sh("git log -1 --format=%B card");

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "work-ref-declare-"));
  put("openspec/specs/demo/spec.md", spec("It SHALL be.", "It SHALL also be."));
  put("openspec/changes/add-thing/proposal.md", "# add-thing\n");
  sh("git init -q -b main && git config user.email a@b.c && git config user.name t && git add -A && git commit -q -m base");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("one requirement or change touched: the board writes the trailer", () => {
  test("a changed requirement section", async () => {
    deliver({ "openspec/specs/demo/spec.md": spec("It SHALL be twice.", "It SHALL also be."), "a.txt": "a" });
    const before = tip();
    const out = await run();
    expect(out).toEqual({ tip: tip() });
    expect(lastMessage()).toContain("Req: DEMO-01");
    expect(sh("git rev-parse card~1")).toBe(before);
    expect(sh("git diff --name-only card~1 card")).toBe("");
    expect(await workRefRefusalForBranch(repo, "card", { required: () => true })).toBeNull();
  });

  test("a new requirement in its own file", async () => {
    deliver({ "openspec/specs/demo/DEMO-03.md": "### Requirement: DEMO-03 — New\n\nIt SHALL.\n" });
    expect(await run()).toEqual({ tip: tip() });
    expect(lastMessage()).toContain("Req: DEMO-03");
  });

  test("a change folder, the board's own _ folders not counted", async () => {
    deliver({ "openspec/changes/add-thing/tasks.md": "- [x] done\n", "openspec/changes/_visual-proof-auto/visual-proof.json": "{}\n" });
    expect(await run()).toEqual({ tip: tip() });
    expect(lastMessage()).toContain("Change: add-thing");
  });
});

describe("not one: the delivery goes back and the branch is left alone", () => {
  test("two requirements: both are listed", async () => {
    deliver({ "openspec/specs/demo/spec.md": spec("It SHALL be twice.", "It SHALL not be.") });
    const before = tip();
    const out = await run();
    expect(out).toContain("Req: DEMO-01, Req: DEMO-02");
    expect(tip()).toBe(before);
  });

  test("a requirement and a change are two candidates", async () => {
    deliver({ "openspec/specs/demo/spec.md": spec("It SHALL be twice.", "It SHALL also be."), "openspec/changes/add-thing/tasks.md": "x\n" });
    expect(await run()).toContain("Req: DEMO-01, Change: add-thing");
  });

  test("@covers is only a hint, never a declaration", async () => {
    // Split so the spec-coverage scan of this repo does not read the fixture as a tag of this file.
    deliver({ "a.test.ts": "/** @cov" + "ers DEMO-02 */\n" });
    const before = tip();
    const out = await run();
    expect(out).toContain("@covers");
    expect(out).toContain("DEMO-02");
    expect(tip()).toBe(before);
  });

  test("a reference that does not resolve is not covered up", async () => {
    deliver({ "openspec/specs/demo/spec.md": spec("It SHALL be twice.", "It SHALL also be.") }, "work\n\nReq: DEMO-99");
    const before = tip();
    expect(await run()).toContain("DEMO-99");
    expect(tip()).toBe(before);
  });

  test("a branch that already declares passes untouched", async () => {
    deliver({ "a.txt": "a" }, "work\n\nReq: DEMO-02");
    const before = tip();
    expect(await run()).toBeNull();
    expect(tip()).toBe(before);
  });
});
