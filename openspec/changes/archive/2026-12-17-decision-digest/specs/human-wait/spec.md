## ADDED Requirements

### Requirement: HOLD-40 — Il riepilogo è spento finché il proprietario non sceglie le ore

`scheduledDelivery.digest.hours` SHALL accendere il riepilogo delle decisioni; senza ore valide (0-23) il riepilogo SHALL restare spento e nulla SHALL partire.

#### Scenario: nessuna ora
- **GIVEN** `scheduledDelivery` senza `digest`
- **WHEN** il battito gira
- **THEN** non parte nessun riepilogo

### Requirement: HOLD-41 — Un testo numerato con le decisioni prima

Il riepilogo SHALL numerare gruppi (G) e righe (G.K, K da 1 a 9), mostrare per prime al massimo `maxDecisions` card con opzioni e la consigliata, mettere il resto in coda col solo numero, dire in una riga le automazioni che falliscono e restare entro `maxLines`. Nella stessa giornata locale uno stesso elemento SHALL tenere lo stesso numero.

#### Scenario: un elemento nuovo alle 14
- **GIVEN** un riepilogo delle 9 che ha dato 1.1 a una card
- **WHEN** alle 14 arriva un elemento nuovo
- **THEN** la card resta 1.1 e il nuovo prende un numero mai usato quel giorno

### Requirement: HOLD-42 — Le risposte sono a forme chiuse

Una risposta SHALL essere `ok`, `ok ma N.N no`, oppure un elenco di `N.N ok|no[: motivo]|<numero opzione>|<parola>`. Un numero che il riepilogo non aveva SHALL essere nominato nell'errore; ogni altra forma SHALL essere rifiutata col motivo, mai indovinata.

#### Scenario: numero sconosciuto
- **GIVEN** un riepilogo con 1.1 e 1.2
- **WHEN** arriva «9.9 ok»
- **THEN** la risposta è rifiutata e l'errore nomina 9.9

### Requirement: HOLD-43 — Una risposta arriva alla card come un click

Una risposta a una card con domanda a opzioni SHALL passare dalla stessa rotta dei pulsanti della board, con `answerTo` uguale alla domanda; una card senza opzioni riceve un commento; chat, voci del registro e automazioni SHALL essere rimandate all'app. Un elemento cambiato dopo l'invio SHALL essere rifiutato.

#### Scenario: «ok» su una domanda aperta
- **GIVEN** una card con una domanda instradata aperta, nel riepilogo come 1.1
- **WHEN** arriva «ok» su `POST /api/digest/reply`
- **THEN** la risposta consigliata è consegnata alla domanda e la domanda si chiude

### Requirement: HOLD-44 — Si invia all'ora, una volta, e non nelle ore di silenzio

Il riepilogo SHALL partire quando l'ultima ora configurata di oggi è passata e da allora non ne è partito un altro, se c'è qualcosa di nuovo (o è il primo del giorno con qualcosa dentro); mai nelle ore di silenzio, e solo dal server primario.

#### Scenario: niente di nuovo
- **GIVEN** un riepilogo delle 9 con gli stessi elementi di adesso
- **WHEN** sono le 14:05
- **THEN** non parte nulla
