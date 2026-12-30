# Barra

Ogni riga è un comando che esce diverso da zero quando la regola si rompe.

- **ZOOM-01, i livelli.** `bun test ./client/src/components/Board/boardZoom.test.ts`: cinque scatti in ordine, senza «Progetti» su un solo progetto, scelta salvata per board, un passo indietro da ogni punto. Mutazione: togliere il filtro su un solo progetto, il test diventa rosso.
- **ZOOM-02, il quadro.** `bun test ./client/src/components/Board/overviewModel.test.ts`: colore e ordine dei quadratini, posto del riquadro aperto (le righe sopra non cambiano), card senza versione. Mutazione: ordinare le ferme prima delle ambra.
- **ZOOM-03, il volo.** `bun test ./client/src/components/Board/zoomFlight.test.ts`: la copia parte e arriva ritagliata a misura, le righe che escono dal fondo non si ammucchiano sul bordo, un volo interrotto riparte da dove si è. Mutazione: ripartire dal rettangolo iniziale.
- **ZOOM-04, niente si perde.** `bun test ./client/src/components/Board/goals.test.ts`: ogni card raccolta in una versione ha una forma, e una sola. Mutazione: togliere il segno di «già presa».
- **ZOOM-05, nell'app.** `playwright test tests/e2e/board-zoom.spec.ts` (Chromium e WebKit): una forma per ogni card a ogni livello, layout intatto anche dopo un ricarico, apertura sul posto entro 2 px, trascinamento, creazione, archivio, card chiuse, tastiera, axe nei due temi. Mutazione: far scrivere la vista al cursore.
- **ZOOM-06, coi dati veri in sola lettura.** Giro completo a 1440x900 e 375x812 e tempi: primo movimento sotto 200 ms, nessun buco oltre 50 ms nel volo.
- Resta verde ciò che era verde: i test dei file toccati e di chi li importa, `bun run check:bloat`, `check:comment-language`, `check:ui-language`, typecheck del client.
