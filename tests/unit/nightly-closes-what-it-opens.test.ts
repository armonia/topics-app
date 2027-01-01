/**
 * @covers E2E-GATE-08
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const src = readFileSync(join(ROOT, ".github", "workflows", "e2e-nightly.yml"), "utf8");
const board = (file: string) => readFileSync(join(ROOT, "native", "server-review", "src", "ci", file), "utf8");

/**
 * THE NIGHTLY CAN ALSO SAY IT IS GREEN AGAIN.
 *
 * A red night opens one card on the board (GATE-48), and the card promises to
 * close by itself on the first green night. The night the workflow stays red for
 * weeks, that branch is never run: measured on 17/08 on the issue it replaced,
 * twenty runs, twenty failures, the closing step skipped in every one.
 *
 * The behaviour is proven on the board (native/server-app, `review/tests/nightly.rs`).
 * What is watched here are the joints between the workflow and the board, which a
 * careless edit breaks in silence: the green night is published, under the name
 * the board reads, by a job that always runs and may write.
 */
describe("la nightly sa chiudere ciò che ha aperto", () => {
  const esito = src.slice(src.indexOf("  esito:"));

  test("il verde viene pubblicato come il rosso, e la vecchia segnalazione si chiude", () => {
    // Only a cancelled run has no verdict: a `== 'failure'` here would never close the card.
    expect(esito).toMatch(/if: needs\.e2e-full\.result != 'cancelled'\n[\s\S]*?ci-state-file\.sh put nightly-red\.json/);
    expect(src).toContain("Chiudi la segnalazione se la nightly è tornata verde");
    expect(src).toContain("if: needs.e2e-full.result == 'success'");
    expect(src).toContain('state: "closed"');
  });

  test("scrive e legge lo STESSO file sullo stesso ramo", () => {
    expect(esito).toContain("ci-state-file.sh put nightly-red.json");
    expect(board("main_ci.rs")).toContain("origin/ci-state:nightly-red.json");
  });

  test("il job dell'esito gira anche quando la suite passa", () => {
    expect(esito).toContain("needs: e2e-full");
    expect(
      esito.includes("if: always()"),
      "senza `always()` il job dell'esito non parte quando la matrix fallisce, e la card non nasce",
    ).toBe(true);
    // `ci-state` is written with `contents`, the old issue is closed with `issues`.
    expect(esito).toContain("contents: write");
    expect(esito).toContain("issues: write");
  });

  test("la promessa scritta nella card corrisponde al codice", () => {
    expect(board("nightly.rs")).toContain("La card si chiude da sola alla prima notte verde.");
    expect(board("after.rs")).toContain("close_by_system");
  });
});
