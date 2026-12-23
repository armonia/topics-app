### Requirement: KANBAN-REVIEW-BOUNCE-01 — Un tetto ai rimbalzi review → lavoro manda la card al proprietario

Una card NON SHALL poter tornare da review a in lavoro all'infinito: ogni ritorno
sveglia il coordinatore con un turno pieno. Dopo MAX_REVIEW_BOUNCES (3) ritorni
da review a `in_progress` fatti da un attore NON umano (Regia, agente,
dispatcher), il successivo SHALL essere rifiutato: la card resta in review, la
descrizione riceve UNA riga `aspetta: <proprietario>` con la domanda, e nel filo
SHALL comparire una nota di servizio. Un nuovo tentativo NON SHALL aggiungere
un'altra riga: aggiorna il numero in quella esistente. Le sotto-card, che non
hanno colonne di review, NON SHALL essere toccate.

Un rimando rifiutato SHALL fermarsi lì: una card senza sessione, o consegnata da
un nodo, NON SHALL tornare in `todo`, e nessun agente SHALL essere risvegliato.
Il rifiuto SHALL azzerare la decisione di landare (`land_intent`), e finché la
riga del tetto resta né l'auto-land né lo sweep SHALL unire o rimandare la card;
una persona che chiede di landare passa sempre.

La mossa di una PERSONA review → `in_progress` NON SHALL mai essere fermata dal
tetto: è la risposta alla domanda. Quando passa, o quando la persona porta la
card fuori dalla review verso un'altra colonna, la riga `aspetta` del tetto
SHALL essere tolta e il conteggio SHALL ripartire da lì: contano solo i rimbalzi
successivi all'ultimo sblocco. I rimandi in lavoro fatti da una persona NON
SHALL mai essere contati: il conteggio guarda l'autore di ogni riga di stato.

Su una board il cui reviewer copre classi (`reviewerCovers` non vuoto) il solo
rimando per rosso della CI (firma `system`, che ha già il suo tetto di giri) NON
SHALL essere fermato né contato: il log torna all'agente e nessuno è interrogato.
Regia e agenti restano sotto il tetto anche su quelle board.

#### Scenario: il quarto rimbalzo dell'agente
- **GIVEN** una card tornata in lavoro 3 volte dalla review
- **WHEN** un agente la rimanda in lavoro una quarta volta
- **THEN** la card SHALL restare in review con la riga `aspetta: <proprietario>`

#### Scenario: nessuna sessione da riprendere
- **GIVEN** una card al tetto, senza sessione o consegnata da un nodo
- **WHEN** la Regia la rifiuta
- **THEN** la card SHALL restare in review e NON SHALL tornare in `todo`

#### Scenario: la card ferma non atterra
- **GIVEN** una card verde con una decisione di landare
- **WHEN** il tetto rifiuta il rimando
- **THEN** `land_intent` SHALL essere vuoto e lo sweep NON SHALL unirla

#### Scenario: la persona risponde
- **GIVEN** una card bloccata dal tetto
- **WHEN** una persona la porta in `in_progress`
- **THEN** la mossa SHALL passare, la riga SHALL sparire e il conteggio SHALL ripartire

#### Scenario: i rimandi di una persona non consumano il tetto
- **GIVEN** una card che una persona ha rimandato in lavoro 3 volte dalla review
- **WHEN** un agente la rimanda in lavoro
- **THEN** il rimando SHALL passare

#### Scenario: board con reviewer che copre classi
- **GIVEN** una board con `reviewerCovers` non vuoto
- **WHEN** il rosso della CI rimanda la card all'agente una quarta volta
- **THEN** la card SHALL tornare in lavoro senza domanda a una persona
- **AND** il quarto rimando della Regia SHALL restare in review con `aspetta`

> Tests: `server/services/tasks.review-bounce-cap.test.ts`, `server/routes/tasks.red-bounce.test.ts`, `server/routes/tasks.review-bounce-cap.test.ts`, `server/routes/tasks.autoland.test.ts`.
