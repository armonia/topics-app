## ADDED Requirements

### Requirement: FILES-USAB-01 — Aprire un file apre una tab, da ogni punto

Aprire un file SHALL creare una tab vera, come per i processi, da ogni punto d'ingresso: file explorer della sidebar, percorso in chat, palette, link nel markdown. La tab SHALL restare finché non la si chiude e SHALL NOT essere sostituita dal file aperto dopo; un file già aperto SHALL riattivare la sua tab. Un'anteprima temporanea SHALL essere solo una scelta esplicita.

#### Scenario: Due file dalla sidebar, due tab
- **GIVEN** il file explorer di un progetto con `a.ts` e `b.ts`
- **WHEN** si apre `a.ts` e poi `b.ts` dalla sidebar
- **THEN** ci sono due tab, `a.ts` e `b.ts`

#### Scenario: Stesso comportamento dalla chat
- **GIVEN** `a.ts` già aperto in una tab
- **WHEN** si sceglie «Apri» sull'anteprima di `a.ts` in chat
- **THEN** si riattiva la tab di `a.ts` e non se ne apre una seconda
