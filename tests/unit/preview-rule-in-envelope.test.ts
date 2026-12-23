/**
 * La regola dell'anteprima (PREVIEW_RULE) deve vivere nell'envelope dell'agente,
 * non nel thread di chi rivede.
 *
 * ── Prima (cbbaf0b6) ────────────────────────────────────────────────────────
 * `promoteReviewPreview` scriveva a ogni ingresso in review senza allegati un
 * paragrafo di cinque righe («Consegna SENZA anteprima…») nel thread della card.
 * Il pubblico era sbagliato: chi rivede non puo' allegare niente.
 *
 * ── Dopo ────────────────────────────────────────────────────────────────────
 * `PREVIEW_RULE` (shared/board.ts) sta in `buildKickoff` e `buildResume`:
 * l'agente legge le istruzioni PRIMA di consegnare, non a consegna fatta.
 * Il thread della card riceve al piu' una riga `kind:'service'` (ripiegata nel
 * drawer) quando c'e' un allegato scartato per forma.
 *
 * I due test qui SCANSIONANO IL SORGENTE (come molti altri gate di questo repo)
 * invece di istanziare il servizio: e' la forma piu' diretta per dire
 * «PREVIEW_RULE e' referenziata QUI e il paragrafo NON e' piu' in quel file».
  * @covers PREVENV-01
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readDispatcherSource } from "../helpers/dispatcher-source";

const ROOT = resolve(import.meta.dir, "..", "..");

function src(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf8");
}

describe("PREVIEW_RULE nell'envelope dell'agente", () => {
  test("buildKickoff in task-dispatcher.ts porta la riga di rinvio all'anteprima", () => {
    const dispatcher = readDispatcherSource();
    // La costante deve essere USATA dentro buildKickoff, non solo importata.
    // Il modo piu' diretto e' cercare il letterale subito dopo l'import check.
    // The kickoff carries a one-line pointer (D23 level 3): the full rule stays in the
    // `preview_image` tool description and in the resume.
    expect(dispatcher).toContain("GENERIC_GATES_RULE");
    expect(dispatcher).toContain("PREVIEW_KICKOFF_LINE");
    // Verifica che appaia all'interno della funzione buildKickoff (tra la firma
    // e la chiusura della funzione successiva), non solo nell'import.
    const kickoffStart = dispatcher.indexOf("function buildKickoff(");
    const kickoffEnd = dispatcher.indexOf("\n  function ", kickoffStart + 1);
    const kickoffBody = dispatcher.slice(kickoffStart, kickoffEnd > kickoffStart ? kickoffEnd : undefined);
    expect(kickoffBody).toContain("PREVIEW_KICKOFF_LINE");
  });

  test("buildResume in task-dispatcher.ts referenzia PREVIEW_RULE", () => {
    const dispatcher = readDispatcherSource();
    const resumeStart = dispatcher.indexOf("function buildResume(");
    const resumeEnd = dispatcher.indexOf("\n  function ", resumeStart + 1);
    const resumeBody = dispatcher.slice(resumeStart, resumeEnd > resumeStart ? resumeEnd : undefined);
    expect(resumeBody).toContain("PREVIEW_RULE");
  });

  test("buildResume in task-dispatcher.ts referenzia RECOMMENDED_OPTION_RULE", () => {
    // Same shape as the case above, same failure: an agent that comes back has
    // ONLY this message in front of it, and the recommended-option rule also
    // lives in the schema of the two comment tools - which the model reads when
    // it CALLS the tool, not while it decides whether the answer needs options
    // at all. Rule 5-bis of docs/board-protocol.md: one string for the envelopes
    // and for the two `options` descriptions.
    const dispatcher = readDispatcherSource();
    const resumeStart = dispatcher.indexOf("function buildResume(");
    const resumeEnd = dispatcher.indexOf("\n  function ", resumeStart + 1);
    const resumeBody = dispatcher.slice(resumeStart, resumeEnd > resumeStart ? resumeEnd : undefined);
    expect(resumeBody).toContain("RECOMMENDED_OPTION_RULE");
  });

  test("promoteReviewPreview non scrive piu' il paragrafo operativo nel thread", () => {
    // The barrel `shared.ts` is split into `shared-*.ts` modules: read the one that
    // defines the function, and only that one (another module does contain the checked phrase).
    const dir = resolve(ROOT, "server/services/tasks");
    const tasks = readdirSync(dir)
      .filter((f) => /^shared(-[a-z-]+)?\.ts$/.test(f))
      .map((f) => readFileSync(resolve(dir, f), "utf8"))
      .find((text) => text.includes("function promoteReviewPreview(")) ?? "";
    // Cerca il corpo di promoteReviewPreview tra la sua firma e la funzione
    // successiva.
    const fnStart = tasks.indexOf("function promoteReviewPreview(");
    expect(fnStart).toBeGreaterThan(-1);
    const next = tasks.slice(fnStart + 1).search(/\n\s*function /);
    const fnBody = tasks.slice(fnStart, next >= 0 ? fnStart + 1 + next : undefined);
    // Il testo operativo «Consegna SENZA anteprima» non deve piu' comparire
    // come stringa scritta nel thread.
    expect(fnBody).not.toContain("Consegna SENZA anteprima");
    // Stesso controllo per la forma piu' corta (anche cambiando maiuscole).
    expect(fnBody.toLowerCase()).not.toContain("senza anteprima");
  });
});

describe("PREVIEW_RULE e spec e2e", () => {
  test("indica lo spec e2e e non vieta ogni browser", async () => {
    const { PREVIEW_RULE } = await import("../../shared/board");
    expect(PREVIEW_RULE).toContain("page.screenshot");
    expect(PREVIEW_RULE).toContain("video: 'on'");
    expect(PREVIEW_RULE).toContain("comment_task media");
    expect(PREVIEW_RULE).not.toContain("none may be launched here");
    expect(PREVIEW_RULE).not.toContain("can open a browser");
    expect(PREVIEW_RULE).not.toMatch(/pw-remote|offload|\bvis\b/);
  });
});
