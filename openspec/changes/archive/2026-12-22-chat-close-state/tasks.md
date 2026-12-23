# Tracce
- [x] 1.1 Funzione pura del verdetto e lettura dei fatti a insiemi. Barra: `server/close-state/service.test.ts`.
- [x] 1.2 Attese che si sciolgono da sole, comprese le pull request solo nominate (`server/pr-waits/service.ts`).
- [x] 1.3 Un lettore solo della frase, con il corpus di 100 messaggi invariato. Barra: `shared/close-phrase.test.ts`.
- [x] 2.1 Strumento `declare_close_state`. Barra: `server/mcp/close-state-tools.test.ts`.
- [x] 2.2 Archiviazione automatica sul verdetto esplicito. Barra: `server/services/finished-session-archive.test.ts`.
- [x] 2.3 Archiviazione automatica dopo il giro di fine lavoro chiesto da un hook `turn-end`. Barra: `server/close-state/service.test.ts`.
- [x] 3.1 Passaggio in una transazione, annullo, attesa che segue la chat che riceve anche a metà di un giro.
- [x] 4.1 Riga unica sotto l'ultimo messaggio, dal vivo. Barra: `tests/e2e/chat-close-button.spec.ts`.
