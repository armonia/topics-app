### Requirement: KANBAN-SPENT-CARD-01 — Una card coi tentativi finiti non torna in coda per fallire

Nessun automatismo SHALL portare o lasciare in `todo` una card che ha già speso tutti i tentativi della board, perché lo smistatore la segnerebbe fallita senza che nessuno ci lavori. Quando il triage del backlog la giudica fattibile, in deroga a KANBAN-125, e quando lo smistatore la trova legata a una chat che non esiste più: se la card ha un ramo o un commit di consegna SHALL andare in `review`, dicendo che cosa manca; altrimenti SHALL restare in `backlog` in attesa di una persona, col motivo. Lo smistatore NON SHALL scrivere che il task riparte quando non ripartirà. Una card che torna da `done` a `todo` è un guasto tornato: i tentativi SHALL ripartire da zero, chiunque la riapra. Con tentativi ancora disponibili il triage SHALL rimetterla in `todo` come prima.

#### Scenario: il triage trova fattibile una card senza tentativi
- **GIVEN** una card in backlog coi tentativi finiti e il verdetto «todo»
- **WHEN** gira il triage
- **THEN** con un ramo SHALL andare in review, senza SHALL restare in backlog, e in nessun caso SHALL passare da todo

#### Scenario: chat sparita e tentativi finiti
- **GIVEN** una card in todo, coi tentativi finiti, legata a una chat che non esiste più
- **WHEN** gira lo smistatore
- **THEN** con del lavoro SHALL andare in review, senza SHALL tornare in backlog in attesa di una persona, e non SHALL essere segnata fallita

#### Scenario: un lavoro programmato riapre la card del suo allarme
- **GIVEN** una card in done coi tentativi finiti
- **WHEN** un agente la riporta in todo
- **THEN** un turno SHALL partire

> Tests: `native/server-app/src/wire/system_around/jobs/placement/tests.rs`, `native/server-dispatcher/src/tick.rs`, `native/server-tasks/src/service/write_tests.rs`.
