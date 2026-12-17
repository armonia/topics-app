# Riepilogo delle decisioni

## Perché
L'elenco «ti aspetta» (`GET /api/needs-you`) vive solo dentro Topics. Chi possiede l'installazione deve poterlo ricevere fuori, alle ore che sceglie, e rispondere con un testo corto che arriva alle card come un click sui pulsanti.

## Cosa cambia
- `scheduledDelivery.digest` (`hours`, `maxDecisions`, `maxLines`): senza ore il riepilogo è spento.
- `server/digest/`: elementi, testo numerato, risposta, orario, stato dell'ultimo invio, applicazione.
- `GET /api/digest/preview`, `POST /api/digest/reply`, `POST /api/digest/send`.
- Un battito di 5 minuti, solo sul primario, che invia quando l'orario lo dice.

## Barra
`bun test server/digest server/routes/digest.test.ts` esce 0.

## Fuori
- Ricevere le risposte da un canale: chi riceve il testo lo passa a `POST /api/digest/reply`.
