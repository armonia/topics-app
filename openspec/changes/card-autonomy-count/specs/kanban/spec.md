## ADDED Requirements

### Requirement: KANBAN-AUTONOMY-01 — Chi è intervenuto sulle card finite

Per le card spedite dal motore e chiuse in una finestra di date, il server SHALL dire chi ha agito a ogni passaggio di stato e la classe di ogni intervento, senza scrivere nel database, secondo questa regola:
- **persona**: `user` scritto dall'interfaccia (`origin = interface`), un ospite, o un turno di chat con una persona;
- **chat o agente**: `agent:<id>` di una sessione nota che non è della card;
- **motore**: `system`, `dispatcher`, `verifier`, le sessioni della card, e `agent` senza id su una consegna;
- **non attribuibile**: il resto, compreso `user` via API e un'unione su main che nulla dice chi abbia chiesto.

Ogni card SHALL essere contata una volta sola: con persona, altrimenti con chat o agente, altrimenti non attribuibile, altrimenti da sola. L'accodamento di un'unione SHALL NOT contare come rilancio se non segue un'unione fallita. Topics SHALL mostrare per board i quattro conteggi degli ultimi 7 giorni, calcolati fuori dal processo principale.

#### Scenario: firma mancante
- **GIVEN** una card unita su main senza la nota dell'atterraggio automatico né una riga che dica chi l'ha chiesto
- **WHEN** si contano le card
- **THEN** è non attribuibile, non autonoma

#### Scenario: chat
- **GIVEN** una card rimandata da una sessione che non è la sua
- **WHEN** si contano le card
- **THEN** il passaggio porta «chat» e la classe «rimando»

#### Scenario: `user` via API
- **GIVEN** una card rimandata con firma `user` e origine `api`
- **WHEN** si contano le card
- **THEN** è non attribuibile, non «con persona»

#### Scenario: unione dalla fase CI
- **GIVEN** una card unita su main con `land_intent = auto` e senza interventi
- **WHEN** si contano le card
- **THEN** è arrivata da sola
