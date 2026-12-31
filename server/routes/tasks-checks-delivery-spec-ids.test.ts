/**
 * Two card branches each write a new requirement in the same spec with the
 * "next free id", so a clean-on-text merge brings the same id in twice
 * (`check-spec-coverage.ts` R6). The pre-review realign (what
 * `server/routes/tasks-checks-delivery.ts` calls before measuring) is the
 * thing that discovers it first, 15-20 minutes before any CI would.
 *
 * @covers KANBAN-123, KANBAN-129
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge } from "../services/task-automerge";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/ramo-spec";
const WITH_REAL_GIT = slackMs(30_000);

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function commit(cwd: string, path: string, body: string, message: string): void {
  const abs = join(cwd, path);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

const SPEC = "openspec/specs/widget/spec.md";

function req(id: string, title: string): string {
  return `### Requirement: ${id} — ${title}\n\nThe requirement.\n`;
}

/** Unchanged text on both sides: keeps the two insertion points apart so the merge stays clean (no conflict on the same line). */
const NOTE = "## Note\n\nUnchanged capability text.\n";

/**
 * Built at runtime, not typed as one literal: `check-spec-coverage.ts` reads this very file as
 * TEXT, so spelling the marker whole right next to a fixture id below would register as a real
 * declaration of a requirement that does not exist — the exact R1 false positive this constant
 * avoids.
 */
const COVERS = "@" + "covers";

/**
 * A repo where the branch and main INDEPENDENTLY pick the same "next free
 * id" for a new requirement, each inserting it at a different spot in the
 * file (the branch BEFORE the unchanged note, main AFTER): that is what keeps
 * the text merge clean, exactly like the real bug.
 */
function repoWithParallelIds(opts: { mainTitle: string; branchTitle: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "spec-dup-"));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");

  git(dir, "switch", "-q", "-c", BRANCH);
  commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", opts.branchTitle) + "\n" + NOTE, "ramo: nuovo requisito");
  commit(dir, "tests/widget.test.ts", `/** ${COVERS} X-129 */\nimport { test } from "bun:test";\ntest("X-129: comportamento del ramo", () => {});\n`, "ramo: test");

  git(dir, "switch", "-q", "main");
  commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", opts.mainTitle), "main: nuovo requisito");
  return dir;
}

function landOn(repoPath: string) {
  return createTaskAutoMerge({ resolveTaskMerge: () => ({ repoPath, branch: BRANCH, defaultBranch: "main" }) });
}

describe("il riallineamento rinumera l'id di spec duplicato del ramo", () => {
  test("stesso X-129 su main e sul ramo: il ramo diventa X-130, main resta intatto, @covers aggiornato", async () => {
    const repo = repoWithParallelIds({ mainTitle: "Requisito di main", branchTitle: "Requisito del ramo" });

    const res = await landOn(repo).realign("t1");

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const spec = git(repo, "show", `${BRANCH}:${SPEC}`);
    expect(spec).toContain("### Requirement: X-129 — Requisito di main");
    expect(spec).toContain("### Requirement: X-130 — Requisito del ramo");
    expect(spec).not.toContain("### Requirement: X-129 — Requisito del ramo");
    const test_ = git(repo, "show", `${BRANCH}:tests/widget.test.ts`);
    expect(test_).toContain(`${COVERS} X-130`);
    expect(test_).toContain("X-130: comportamento del ramo");
    expect(test_).not.toContain("X-129");
    // One extra commit on the branch: the realign merge, amended in place.
    expect(git(repo, "log", "--format=%s", BRANCH)).toContain("Riporta main nel ramo prima del land");
  }, WITH_REAL_GIT);

  test("file toccato da entrambi i lati: solo la riga @covers del ramo si rinumera: quella di main resta X-129", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-shared-file-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    const TEST_FILE = "tests/widget.test.ts";
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");
    commit(dir, TEST_FILE, "import { test } from \"bun:test\";\n", "radice: test");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", "Requisito del ramo") + "\n" + NOTE, "ramo: nuovo requisito");
    commit(dir, TEST_FILE, `/** ${COVERS} X-129 ramo */\nimport { test } from "bun:test";\n`, "ramo: covers in testa al file condiviso");

    git(dir, "switch", "-q", "main");
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", "Requisito di main"), "main: nuovo requisito");
    commit(dir, TEST_FILE, `import { test } from "bun:test";\n/** ${COVERS} X-129 main */\n`, "main: covers in coda al file condiviso");

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const spec = git(dir, "show", `${BRANCH}:${SPEC}`);
    expect(spec).toContain("### Requirement: X-129 — Requisito di main");
    expect(spec).toContain("### Requirement: X-130 — Requisito del ramo");
    const test_ = git(dir, "show", `${BRANCH}:${TEST_FILE}`);
    expect(test_).toContain(`${COVERS} X-130 ramo`);
    expect(test_).toContain(`${COVERS} X-129 main`);
    expect(test_).not.toContain(`${COVERS} X-130 main`);
  }, WITH_REAL_GIT);

  test("collisione di numeri di migration scoperta al riallineamento: merge annullato, il reason la nomina", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-migration-collision-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    commit(dir, "radice.txt", "radice\n", "radice");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, "runtime/db/migrations/089-ramo.sql", "-- ramo\n", "ramo: migration 089");
    const branchBefore = git(dir, "rev-parse", BRANCH).trim();

    git(dir, "switch", "-q", "main");
    commit(dir, "runtime/db/migrations/089-main.sql", "-- main\n", "main: migration 089");
    const mainBefore = git(dir, "rev-parse", "main").trim();

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("089");
    expect(res.reason).toContain("089-ramo.sql");
    expect(res.reason).toContain("089-main.sql");
    expect(git(dir, "rev-parse", BRANCH).trim()).toBe(branchBefore);
    expect(git(dir, "rev-parse", "main").trim()).toBe(mainBefore);
  }, WITH_REAL_GIT);

  test("spec nuova, mai esistita su main: duplicato ambiguo, merge annullato, il reason nomina id e numero libero", async () => {
    // The file does not exist on main at all: neither of the branch's two
    // occurrences has a main heading to compare against, so there is no way to
    // tell which one is "the branch's own" (here both are) without risking a
    // wrong rename. The realign stops instead of guessing.
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-ambiguous-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    commit(dir, "radice.txt", "radice\n", "radice");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-129", "Prima occorrenza del ramo") + "\n" + req("X-129", "Seconda occorrenza del ramo"), "ramo: requisito duplicato per errore");
    const branchBefore = git(dir, "rev-parse", BRANCH).trim();

    git(dir, "switch", "-q", "main");
    commit(dir, "main-uno.txt", "uno\n", "main: avanzamento");
    const mainBefore = git(dir, "rev-parse", "main").trim();

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("X-129");
    expect(res.reason).toContain("X-130");
    // Nothing was published or rewritten: the realign merge was undone.
    expect(git(dir, "rev-parse", BRANCH).trim()).toBe(branchBefore);
    expect(git(dir, "rev-parse", "main").trim()).toBe(mainBefore);
  }, WITH_REAL_GIT);

  test("stessa riga @covers aggiunta IDENTICA da main e dal ramo: quella di main resta X-129, quella del ramo diventa X-130", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-identical-line-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    const TEST_FILE = "tests/widget.test.ts";
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");
    commit(dir, TEST_FILE, "import { test } from \"bun:test\";\n", "radice: test");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", "Requisito del ramo") + "\n" + NOTE, "ramo: nuovo requisito");
    commit(dir, TEST_FILE, `/** ${COVERS} X-129 */\nimport { test } from "bun:test";\n`, "ramo: covers identico in testa");

    git(dir, "switch", "-q", "main");
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", "Requisito di main"), "main: nuovo requisito");
    commit(dir, TEST_FILE, `import { test } from "bun:test";\n/** ${COVERS} X-129 */\n`, "main: covers identico in coda");

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const spec = git(dir, "show", `${BRANCH}:${SPEC}`);
    expect(spec).toContain("### Requirement: X-129 — Requisito di main");
    expect(spec).toContain("### Requirement: X-130 — Requisito del ramo");
    const lines = git(dir, "show", `${BRANCH}:${TEST_FILE}`).split("\n");
    expect(lines[0]).toBe(`/** ${COVERS} X-130 */`);
    expect(lines[1]).toBe("import { test } from \"bun:test\";");
    expect(lines[2]).toBe(`/** ${COVERS} X-129 */`);
  }, WITH_REAL_GIT);

  test("righe vicine aggiunte da main e dal ramo: lo spostamento di offset non inganna la rinumerazione", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-offset-shift-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    const TEST_FILE = "tests/widget.test.ts";
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");
    commit(dir, TEST_FILE, "import { test } from \"bun:test\";\n", "radice: test");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", "Requisito del ramo") + "\n" + NOTE, "ramo: nuovo requisito");
    commit(
      dir, TEST_FILE,
      `// ramo setup 1\n// ramo setup 2\n/** ${COVERS} X-129 */\nimport { test } from "bun:test";\n`,
      "ramo: covers dopo due righe di setup",
    );

    git(dir, "switch", "-q", "main");
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", "Requisito di main"), "main: nuovo requisito");
    commit(
      dir, TEST_FILE,
      `import { test } from "bun:test";\n// main setup\n/** ${COVERS} X-129 */\n`,
      "main: covers dopo una riga di setup",
    );

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const lines = git(dir, "show", `${BRANCH}:${TEST_FILE}`).split("\n");
    expect(lines[2]).toBe(`/** ${COVERS} X-130 */`);
    expect(lines[5]).toBe(`/** ${COVERS} X-129 */`);
  }, WITH_REAL_GIT);

  test("il ramo MODIFICA una riga esistente (non solo la aggiunge): la rinumerazione segue la riga cambiata, non il suo testo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-modified-line-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    const TEST_FILE = "tests/widget.test.ts";
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");
    commit(dir, TEST_FILE, "/** TODO ramo */\nimport { test } from \"bun:test\";\n/** TODO main */\n", "radice: test");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", "Requisito del ramo") + "\n" + NOTE, "ramo: nuovo requisito");
    commit(
      dir, TEST_FILE,
      `/** ${COVERS} X-129 */\nimport { test } from "bun:test";\n/** TODO main */\n`,
      `ramo: trasforma il TODO in ${COVERS}`,
    );

    git(dir, "switch", "-q", "main");
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", "Requisito di main"), "main: nuovo requisito");
    commit(
      dir, TEST_FILE,
      `/** TODO ramo */\nimport { test } from "bun:test";\n/** ${COVERS} X-129 */\n`,
      `main: trasforma il TODO in ${COVERS}`,
    );

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const lines = git(dir, "show", `${BRANCH}:${TEST_FILE}`).split("\n");
    expect(lines[0]).toBe(`/** ${COVERS} X-130 */`);
    expect(lines[2]).toBe(`/** ${COVERS} X-129 */`);
  }, WITH_REAL_GIT);

  test("main e il ramo inseriscono la stessa riga @covers nello STESSO punto: git la fonde in una sola, ambiguo, merge annullato", async () => {
    // Git does not duplicate an identical hunk inserted at the same spot by
    // both sides: the merged file has ONE line, and git blame credits it to a
    // single parent (usually the branch) even though main wrote it too,
    // independently. Renaming it would erase main's own reference.
    const dir = mkdtempSync(join(tmpdir(), "spec-dup-collapsed-line-"));
    created.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    const TEST_FILE = "tests/widget.test.ts";
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE, "radice: spec");
    commit(dir, TEST_FILE, "import { test } from \"bun:test\";\n", "radice: test");

    git(dir, "switch", "-q", "-c", BRANCH);
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + req("X-129", "Requisito del ramo") + "\n" + NOTE, "ramo: nuovo requisito");
    commit(dir, TEST_FILE, `/** ${COVERS} X-129 */\nimport { test } from "bun:test";\n`, "ramo: covers in testa, stesso punto");
    const branchBefore = git(dir, "rev-parse", BRANCH).trim();

    git(dir, "switch", "-q", "main");
    commit(dir, SPEC, req("X-128", "Requisito esistente") + "\n" + NOTE + "\n" + req("X-129", "Requisito di main"), "main: nuovo requisito");
    commit(dir, TEST_FILE, `/** ${COVERS} X-129 */\nimport { test } from "bun:test";\n`, "main: covers in testa, stesso punto");
    const mainBefore = git(dir, "rev-parse", "main").trim();

    const res = await landOn(dir).realign("t1");

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("X-129");
    expect(res.reason).toContain("X-130");
    expect(git(dir, "rev-parse", BRANCH).trim()).toBe(branchBefore);
    expect(git(dir, "rev-parse", "main").trim()).toBe(mainBefore);
  }, WITH_REAL_GIT);
});
