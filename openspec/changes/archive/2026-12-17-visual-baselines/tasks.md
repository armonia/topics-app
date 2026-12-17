## Tracce
- [x] invarianti DOM generiche (`tests/visual/invariants.ts`), difetti già su main elencati riga per riga in `tests/visual/known.json` (cricchetto, card 161ee06c)
- [x] 14 stati chiave telefono 402x874 e desktop (`tests/visual/screens.spec.ts`), progetti `visual-*` solo con `E2E_VISUAL=1`
- [x] workflow `visual.yml`: confronto nell'immagine Playwright 1.59.1, diff prima/dopo/diff nel commento della PR, aggiornamento da label `aggiorna-screenshot` o `bun run test:visual:update`
- [x] baseline generate in CI e committate dal bot
- [x] prova della barra: 8px di margine rosso con diff (a 0,1%: con l'1% iniziale la home passava, misurato)
- [x] migrazione: 15 test a geometria fissa tolti da 5 spec, 2 spec cancellate (-845 righe in tests/e2e)
