# Server della CI dinamico

## Perché
Un server CI fisso sempre acceso costa tutto il mese; serve solo quando la coda di merge si allunga.

## Cosa cambia
- Si crea un secondo server quando l'attesa in coda di merge supera 45 minuti, o subito se le PR in coda sono almeno 4 (`CI_DYNAMIC_QUEUE_DEPTH`).
- A coda vuota si cancella solo quando l'ora già pagata sta per finire.
- Se l'ora successiva non ci sta, 35 minuti prima della fine (`CI_DYNAMIC_DRAIN_MIN`) i runner perdono le etichette: finiscono i lavori in corso, non ne arrivano di nuovi, e la cancellazione resta all'orario di prima.
- Tetto mensile 10 $ contando ogni ora iniziata; mai due server insieme.
- Token, location, tipo e prezzo vengono dalla configurazione, mai dal codice.

## Barra
`bun test scripts/ci-dynamic-server.test.ts` esce 0.
