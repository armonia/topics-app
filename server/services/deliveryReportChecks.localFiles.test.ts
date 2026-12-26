/**
 * Delivery-report file checks on names git does not track: a list of bare
 * extensions, agent files that live outside the repo and ignored files are not
 * accused; an invented file still is.
 *
 * @covers KANBAN-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReport } from "./deliveryReportChecks";
import { probeForRoot } from "./deliveryReportProbe";
import { gitEnv } from "../../tests/setup/bun-test-preload";

let scratch: string;
let repo: string;
let home: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "delivery-local-files-"));
  repo = join(scratch, "repo");
  home = join(scratch, "home");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv(), stdio: "ignore" });
  mkdirSync(join(repo, ".github"), { recursive: true });
  git("init", "-q");
  // CLAUDE.md is ignored and absent: an agent worktree does not carry it.
  writeFileSync(join(repo, ".gitignore"), "CLAUDE.md\ndocs/*\n!CHANGELOG.md\n");
  writeFileSync(join(repo, ".github", "ci.yml"), "on: push\n");
  writeFileSync(join(repo, "app.ts"), "export {};\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  const memory = join(home, ".claude", "projects", "-some-project", "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "MEMORY.md"), "- index\n");
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The file paths the check accuses for this report. */
async function accused(report: string): Promise<string[]> {
  const probe = await probeForRoot(repo).prepare!([report], { homeDirectory: home });
  return checkReport(report, probe)
    .filter((f) => f.code === "file-missing")
    .map((f) => f.detail.split(" corrisponde a ")[1]!);
}

describe("names git does not track", () => {
  test("a list of bare extensions is not a file", async () => {
    expect(await accused("Ora controlla i file .md/.txt/.js.")).toEqual([]);
    expect(await accused("Estensioni `.ts/.tsx` coperte.")).toEqual([]);
  });

  test("a list of compound suffixes is not a file", async () => {
    expect(await accused("Coperti `.test.ts/.test.tsx` e .d.ts/.spec.js.")).toEqual([]);
    expect(await accused("Solo i file `.test.ts`.")).toEqual([]);
    // Two dot names that are not suffixes are still a path.
    expect(await accused("Scritto `.cache/.inventato.json`.")).toEqual([".cache/.inventato.json"]);
  });

  test("MEMORY.md living outside the repo is not accused", async () => {
    expect(await accused("Aggiornato MEMORY.md.")).toEqual([]);
    expect(await accused("Aggiornato `memory/MEMORY.md`.")).toEqual([]);
    expect(await accused("Aggiornato `~/.claude/projects/-some-project/memory/MEMORY.md`.")).toEqual([]);
    expect(await accused(`Aggiornato ${home}/.claude/projects/-some-project/memory/MEMORY.md.`)).toEqual([]);
  });

  test("CLAUDE.md listed in .gitignore is not accused", async () => {
    expect(await accused("Aggiornato CLAUDE.md.")).toEqual([]);
  });

  test("a tracked file in a dot folder is found", async () => {
    expect(await accused("Toccato `.github/ci.yml` e `./app.ts`.")).toEqual([]);
  });

  test("an invented file is still accused", async () => {
    expect(await accused("Scritto `inventato.ts`.")).toEqual(["inventato.ts"]);
    expect(await accused("Vedi .md/.txt e `mai-scritto.md`.")).toEqual(["mai-scritto.md"]);
    // A wildcard rule or a negation says nothing about one particular file.
    expect(await accused("Scritto `docs/inventato.md`.")).toEqual(["docs/inventato.md"]);
    expect(await accused("Scritto CHANGELOG.md.")).toEqual(["CHANGELOG.md"]);
    // An ignored name under a folder that does not exist is invented too.
    expect(await accused("Scritto `nessuna/cartella/CLAUDE.md`.")).toEqual(["nessuna/cartella/CLAUDE.md"]);
    expect(await accused("Aggiornato `~/.claude/mai.md`.")).toEqual(["~/.claude/mai.md"]);
  });
});
