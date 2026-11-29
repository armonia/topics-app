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
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "fs";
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
  return `### Requirement: ${id} — ${title}\n\nIl requisito.\n`;
}

/** Testo invariato da entrambi i lati: separa i due punti d'inserimento così la fusione resta pulita (non un conflitto sulla stessa riga). */
const NOTE = "## Nota\n\nTesto invariato della capability.\n";

/**
 * Un repo dove il ramo e main scelgono INDIPENDENTEMENTE lo stesso "prossimo
 * id libero" per un requisito nuovo, ciascuno inserendolo in un punto diverso
 * del file (il ramo PRIMA della nota invariata, main DOPO): è quello che rende
 * la fusione pulita sul testo, come nel bug vero.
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
  commit(dir, "tests/widget.test.ts", `/** @covers X-129 */\nimport { test } from "bun:test";\ntest("X-129: comportamento del ramo", () => {});\n`, "ramo: test");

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
    expect(test_).toContain("@covers X-130");
    expect(test_).toContain("X-130: comportamento del ramo");
    expect(test_).not.toContain("X-129");
    // Un solo commit in più sul ramo: il merge di riallineamento, amendato in loco.
    expect(git(repo, "log", "--format=%s", BRANCH)).toContain("Riporta main nel ramo prima del land");
  }, WITH_REAL_GIT);

  test("spec nuova, mai esistita su main: duplicato ambiguo, merge annullato, il reason nomina id e numero libero", async () => {
    // Il file non esiste affatto su main: nessuna delle due occorrenze del
    // ramo ha un'intestazione di main con cui confrontarsi, quindi non si può
    // dire quale sia "del ramo" (qui lo sono entrambe) senza rischiare di
    // rinumerare quella sbagliata. Il riallineamento si ferma, non indovina.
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
    // Niente è stato pubblicato né riscritto: il merge di riallineamento è stato annullato.
    expect(git(dir, "rev-parse", BRANCH).trim()).toBe(branchBefore);
    expect(git(dir, "rev-parse", "main").trim()).toBe(mainBefore);
  }, WITH_REAL_GIT);
});
