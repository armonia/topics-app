### Requirement: KANBAN-REVIEW-BOUNCE-01 — Un tetto ai rimbalzi review → lavoro manda la card al proprietario

Una card NON SHALL poter tornare da review a in lavoro all'infinito: ogni ritorno
sveglia il coordinatore con un turno pieno. Dopo MAX_REVIEW_BOUNCES (3) ritorni
da review a `in_progress` fatti da un attore NON umano (Regia, agente,
dispatcher), il successivo SHALL essere rifiutato: la card resta in review, la
descrizione riceve UNA riga `aspetta: <proprietario>` con la domanda, e nel filo
SHALL comparire una nota di servizio. Un nuovo tentativo NON SHALL aggiungere
un'altra riga: aggiorna il numero in quella esistente. Le sotto-card, che non
hanno colonne di review, NON SHALL essere toccate.

La mossa di una PERSONA review → `in_progress` NON SHALL mai essere fermata dal
tetto: è la risposta alla domanda. Quando passa, la riga `aspetta` del tetto
SHALL essere tolta e il conteggio SHALL ripartire da lì: contano solo i rimbalzi
successivi all'ultimo sblocco.

#### Scenario: il quarto rimbalzo dell'agente
- **GIVEN** una card tornata in lavoro 3 volte dalla review
- **WHEN** un agente la rimanda in lavoro una quarta volta
- **THEN** la card SHALL restare in review con la riga `aspetta: <proprietario>`

#### Scenario: la persona risponde
- **GIVEN** una card bloccata dal tetto
- **WHEN** una persona la porta in `in_progress`
- **THEN** la mossa SHALL passare, la riga SHALL sparire e il conteggio SHALL ripartire

> Tests: `server/services/tasks.review-bounce-cap.test.ts`.
