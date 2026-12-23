# Server della CI dinamico

## Perché
Un server CI fisso sempre acceso costa tutto il mese; serve solo quando la coda di merge si allunga.

## Cosa cambia
- Si crea un secondo server quando l'attesa in coda di merge supera 45 minuti, si cancella a coda vuota.
- Tetto mensile 10 $ contando ogni ora iniziata; mai due server insieme.
- Token, location, tipo e prezzo vengono dalla configurazione, mai dal codice.

## Barra
`bun test scripts/ci-dynamic-server.test.ts` esce 0.
