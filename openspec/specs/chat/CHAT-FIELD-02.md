### Requirement: CHAT-FIELD-02 — Il testo ha una riga sua, i comandi quella sotto

Da 768 px in su la card del campo SHALL stare su due righe, vuota e piena, in ogni chat e a ogni
larghezza del riquadro: sopra il testo, a tutta larghezza; sotto «+» a sinistra e, a destra, il modello se non è il solito,
l'anello del contesto (col numero solo vicino al limite) e il posto di microfono, invio e «ferma».
Fuori dalla card NON SHALL esserci un'altra riga. Sotto i 768 px la stessa card si ripiega su una riga
solo da vuota e senza cursore (CHAT-FIELD-03).

In cima al «+» SHALL esserci quattro righe, ognuna col suo valore e con ciò che la cambia: Modello,
Impegno, Permessi («Come il progetto» se non sono cambiati) e Veloce («acceso», «spento»). Ognuna ha la sua
icona, nella stessa colonna delle voci sotto. Un livello d'impegno si dice in parole («Molto alto»), mai col nome
che gli dà il motore. Un valore
che si scosta dal solito è in colore; con permessi diversi dal solito il «+» è acceso.

Sulla riga dei comandi il modello SHALL esserci solo quando non è quello abituale (o cambiano sforzo,
velocità o strada). `/model`, `/effort` e la scorciatoia aprono lo stesso
pannello di prima.

Microfono e invio SHALL dividersi un posto solo, l'ultimo della riga: a campo vuoto c'è il microfono,
appena c'è qualcosa da mandare (testo, file, immagine) c'è l'invio, e cancellando torna il microfono.
Un turno aperto col campo vuoto mostra solo «ferma»; a turno chiuso «ferma» NON SHALL esserci, anche se
in sottofondo resta del lavoro: quello si ferma dall'elenco dei lavori (CHAT-WORK-01). Con del testo già scritto la voce resta raggiungibile
con la dettatura, nel «+».

Vuoto, il campo SHALL essere alto una riga a ogni larghezza e in ogni lingua: il segnaposto NON SHALL
andare a capo. Sul telefono, su una riga sola, il modello SHALL cedere spazio per primo (senza il segno
della strada, il nome accorciato ma leggibile); se non basta, il segnaposto si accorcia sulla sua riga.

#### Scenario: il modello abituale
- **GIVEN** una chat col modello predefinito
- **THEN** da 768 px la card mostra il testo sopra e, sotto, «+», l'anello e il microfono
- **AND** il «+» dice il nome del modello, e da lì si apre il pannello che lo cambia

#### Scenario: microfono o invio
- **GIVEN** una chat ferma col campo vuoto
- **THEN** in fondo alla riga c'è il microfono e non l'invio
- **WHEN** si scrive un carattere
- **THEN** al suo posto, senza che la riga si sposti, c'è l'invio
- **AND** cancellando il testo torna il microfono

> Prove: `tests/e2e/composer-one-row.spec.ts`, `client/src/components/Chat/composerAction.test.ts`.

#### Scenario: il modello accanto al campo sul telefono
- **GIVEN** una chat con un modello non abituale, a 390 e a 360
- **WHEN** il campo è vuoto
- **THEN** il segnaposto sta su una riga, il campo è alto come i bottoni accanto e il nome del modello si legge

> Prove: `tests/e2e/composer-placeholder-one-line.spec.ts`.
