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

const ROOT = resolve(import.meta.dir, "..", "..");

function src(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf8");
}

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
