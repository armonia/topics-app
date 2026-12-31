/**
 * The push-guard's real output is recognised, so a refused branch can go back
 * to its agent with the list of findings instead of parking blocked.
 *
 * @covers KANBAN-76
 */
import { describe, expect, test } from "bun:test";
import { ensureBranchOnOrigin, pushGuardFindings } from "./branch-on-origin";
import type { GitRunner } from "../../scripts/lib/git/own-commits";

// The guard's real wording and layout, with made-up data.
const REAL_OUTPUT = [
  "[push-guard] git@example.com:acme/app.git è pubblico: push fermato, 2 dati da non pubblicare.",
  "  a1840ca  server/routes/example.test.ts:35  ID Discord: 1000…",
  "  b2951db  server/lib/sample.test.ts:12  nome cliente: Acme…",
  "Togli i dati, riscrivi quei commit e ripusha. Falso positivo: PUSH_GUARD=off git push",
  "error: failed to push some refs to 'git@example.com:acme/app.git'",
].join("\n");

describe("pushGuardFindings", () => {
  test("il formato vero: intestazione e righe sha/file:riga, senza la coda", () => {
    const found = pushGuardFindings(REAL_OUTPUT)!;
    expect(found).toContain("push fermato, 2 dati");
    expect(found).toContain("a1840ca  server/routes/example.test.ts:35");
    expect(found).toContain("b2951db  server/lib/sample.test.ts:12");
    expect(found).not.toContain("PUSH_GUARD=off");
    expect(found).not.toContain("failed to push");
  });

  test("un rifiuto che non è del guard dà null", () => {
    expect(pushGuardFindings("! [rejected] a -> a (non-fast-forward)")).toBeNull();
  });
});

describe("ensureBranchOnOrigin con il guard", () => {
  test("il push fermato dal guard porta l'elenco in `guard`", async () => {
    const run: GitRunner = async (_cwd, args) => {
      if (args[0] === "push") return { code: 1, stdout: "", stderr: REAL_OUTPUT };
      if (args[0] === "fetch") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await ensureBranchOnOrigin("/tmp/repo", "topics/x", run);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.guard).toContain("server/routes/example.test.ts:35");
  });
});
