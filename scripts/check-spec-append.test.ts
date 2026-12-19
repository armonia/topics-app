/**
 * Two cards adding different requirements must not conflict, and appending to spec.md is refused.
 *
 * @covers QG-SPEC-NEW-FILE-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { appendedToSharedSpec } from "./pr-overlap-lib";
import { gitEnv } from "../tests/setup/bun-test-preload";

const SPEC = "openspec/specs/kanban/spec.md";
const reqText = (id: string) => `\n### Requirement: ${id} — titolo di ${id}\n\nIl sistema SHALL fare ${id}.\n\n#### Scenario: ${id}\n- **THEN** ok ${id}\n`;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", env: gitEnv() });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** main with a spec.md; branches a and b each add one requirement with `add`; main then takes a. */
function scenario(add: (cwd: string, id: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "spec-append-"));
  dirs.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  mkdirSync(join(cwd, "openspec/specs/kanban"), { recursive: true });
  writeFileSync(join(cwd, SPEC), `# Kanban\n${reqText("KANBAN-OLD-01")}`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  for (const [br, id] of [["a", "KANBAN-A-01"], ["b", "KANBAN-B-01"]] as const) {
    git(cwd, "checkout", "-q", "-b", br, "main");
    add(cwd, id);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", id);
  }
  git(cwd, "checkout", "-q", "main");
  git(cwd, "merge", "-q", "--no-ff", "-m", "land a", "a");
  // The merge queue builds the group as: main (with the first card) + the second card.
  const mt = git(cwd, "merge-tree", "--write-tree", "main", "b");
  return { cwd, code: mt.code, tree: mt.out.split("\n")[0]! };
}

describe("two cards adding a requirement each", () => {
  test("appending to spec.md conflicts (the failure the cure removes)", () => {
    const r = scenario((cwd, id) => writeFileSync(join(cwd, SPEC), readFileSync(join(cwd, SPEC), "utf8") + reqText(id)));
    expect(r.code).toBe(1);
  });

  test("one file per requirement merges clean and keeps both requirements whole", () => {
    const r = scenario((cwd, id) => writeFileSync(join(cwd, `openspec/specs/kanban/${id}.md`), reqText(id).trimStart()));
    expect(r.code).toBe(0);
    for (const id of ["KANBAN-A-01", "KANBAN-B-01"]) {
      const f = git(r.cwd, "show", `${r.tree}:openspec/specs/kanban/${id}.md`);
      expect(f.out).toBe(reqText(id).trimStart());
    }
    expect(git(r.cwd, "show", `${r.tree}:${SPEC}`).out).toContain("KANBAN-OLD-01");
  });
});

describe("appendedToSharedSpec", () => {
  const base = `# K\n${reqText("K-01")}`;
  test("a new heading in spec.md is flagged", () => {
    expect(appendedToSharedSpec([{ path: SPEC, base, head: base + reqText("K-02") }])).toEqual([{ path: SPEC, id: "K-02" }]);
  });
  test("editing an existing requirement is free", () => {
    expect(appendedToSharedSpec([{ path: SPEC, base, head: base.replace("fare", "fare bene") }])).toEqual([]);
  });
  test("a new per-requirement file and a change delta are fine", () => {
    expect(appendedToSharedSpec([
      { path: "openspec/specs/kanban/K-02.md", base: null, head: reqText("K-02") },
      { path: "openspec/changes/x/specs/kanban/spec.md", base: null, head: reqText("K-03") },
    ])).toEqual([]);
  });
  test("a spec.md new to the tree (a new capability) is fine", () => {
    expect(appendedToSharedSpec([{ path: "openspec/specs/new/spec.md", base: null, head: reqText("N-01") }])).toEqual([]);
  });
});
