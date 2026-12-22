### Requirement: OSLINK-01 — Un link Topics passato da un altro processo apre la card o la chat

Il guscio desktop SHALL riconoscere `/task/<id>`, `?task=` e `/topic/<id>` in
http(s) su 127.0.0.1 o localhost, qualunque porta, e `topics://task/<id>`,
`topics://topic/<id>`: SHALL portare la finestra in primo piano e aprire quel
bersaglio dalla stessa porta del click su una notifica.

Un link arrivato prima che il client ascolti SHALL essere consegnato al suo
avvio. Un URL non riconosciuto SHALL seguire la strada di prima, e NON SHALL
aprire il browser.

#### Scenario: link di una card a app viva
- **GIVEN** l'app aperta
- **WHEN** il sistema le consegna `https://127.0.0.1:3333/task/<id>`
- **THEN** SHALL aprirsi quella card

#### Scenario: URL estraneo
- **GIVEN** un URL di un altro sito
- **THEN** NON SHALL essere instradato come link Topics
