/**
 * The rules of `script-wiring.ts`, on a made-up tree and on this checkout.
 * @covers QG-SCRIPTS-WIRED-01
 */
import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  FOLDER_CEILINGS,
  FOLDER_LIMIT,
  HAND_RUN_LIST,
  crowdedFolders,
  scriptWiringProblems,
  staleHandRunRows,
  unnamedPrograms,
} from "./script-wiring";

const unnamed = (tree: Record<string, string>) => unnamedPrograms(Object.keys(tree), (p) => tree[p] ?? "");

describe("a program somebody names", () => {
  it("is red when nothing names it, its own test and the documentation included", () => {
    expect(
      unnamed({
        "scripts/probe.ts": "// scripts/probe.ts - usage: bun scripts/probe.ts",
        "scripts/probe.test.ts": 'import { x } from "./probe";',
        "docs/perf.md": "run `scripts/probe.ts`",
        "openspec/specs/a/spec.md": "scripts/probe.ts",
        "scripts/baseline.json": '{ "scripts/probe.ts": 1 }',
      }),
    ).toEqual(["scripts/probe.ts"]);
  });

  it("is green when package.json, a workflow, an import or the hand-run list names it", () => {
    expect(
      unnamed({
        "scripts/a.ts": "",
        "scripts/b.sh": "#!/bin/sh",
        "scripts/lib/c.ts": "",
        "scripts/d.mjs": "",
        "package.json": '{ "scripts": { "a": "bun scripts/a.ts" } }',
        ".github/workflows/ci.yml": "run: bash scripts/b.sh",
        "server/x.ts": 'import { c } from "../scripts/lib/c";',
        [HAND_RUN_LIST]: "| `scripts/d.mjs` | whoever |",
      }),
    ).toEqual([]);
  });

  it("is not named by a longer file name that ends the same way", () => {
    expect(unnamed({ "scripts/run.ts": "", "package.json": "bun scripts/e2e-run.ts run.tsx" })).toEqual([
      "scripts/run.ts",
    ]);
  });

  it("sees a program with a shebang and no extension", () => {
    expect(unnamed({ "scripts/tool": "#!/bin/sh\necho", "scripts/notes": "text" })).toEqual(["scripts/tool"]);
  });
});

describe("folder size and hand-run rows", () => {
  const files = (folder: string, n: number) => Array.from({ length: n }, (_, i) => `${folder}/f${i}.ts`);

  it("is red over the limit, or over the ceiling of a folder that still waits for its move", () => {
    expect(crowdedFolders(files("scripts/new", FOLDER_LIMIT), {})).toEqual([]);
    expect(crowdedFolders(files("scripts/new", FOLDER_LIMIT + 1), {})).toHaveLength(1);
    expect(crowdedFolders(files("scripts", 90), { scripts: 90 })).toEqual([]);
    expect(crowdedFolders(files("scripts", 91), { scripts: 90 })).toHaveLength(1);
  });

  it("is red on a row whose program is gone", () => {
    expect(staleHandRunRows(["scripts/a.sh"], "| `scripts/a.sh` | x |\n| `scripts/b.sh` | y |\n")).toHaveLength(1);
  });
});

describe("this checkout", () => {
  const root = resolve(import.meta.dir, "..");

  it("has nothing unnamed and no folder over its ceiling", () => {
    expect(scriptWiringProblems(root)).toEqual([]);
  });

  it("raises no ceiling for a folder other than the one waiting for its move", () => {
    expect(Object.keys(FOLDER_CEILINGS)).toEqual(["scripts"]);
  });
});
