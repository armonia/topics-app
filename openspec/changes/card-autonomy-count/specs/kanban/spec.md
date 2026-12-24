## ADDED Requirements

### Requirement: KANBAN-AUTONOMY-01 — Chi è intervenuto sulle card finite

Per le card spedite dal motore e chiuse in una finestra di date, il server SHALL dire chi ha agito a ogni passaggio di stato e la classe di ogni intervento, senza scrivere nel database, secondo questa regola:
- **con firma di persona**: `user` scritto dall'interfaccia (`origin = interface`), un ospite, o un turno di chat che porta una persona e la chiave d'invio di un client, e non è un rilancio della regia né il risveglio automatico dopo il limite d'uso;
- **chat o agente**: `agent:<id>` di una sessione nota che non è della card;
- **motore**: `system`, `dispatcher`, `verifier`, le sessioni della card, e `agent` senza id su una consegna;
- **non attribuibile**: il resto, compreso `user` via API e un'unione su main che nulla dice chi abbia chiesto.

Ogni card SHALL essere contata una volta sola: con firma di persona, altrimenti non attribuibile, altrimenti con chat o agente, altrimenti da sola. «Senza nessuna persona» SHALL essere la somma di chat o agente e da sola: un passaggio senza firma non vi rientra mai. L'accodamento di un'unione SHALL NOT contare come rilancio se non segue un'unione fallita. Topics SHALL mostrare per board, dentro «Questa board», le card degli ultimi 7 giorni senza nessuna persona, quelle non attribuibili e quelle con firma di persona, calcolate fuori dal processo principale. Un'unione o una chiusura senza firma SHALL comparire una volta sola nell'elenco degli interventi.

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
- **THEN** è non attribuibile, non «con firma di persona»

#### Scenario: unione dalla fase CI
- **GIVEN** una card unita su main con `land_intent = auto` e senza interventi
- **WHEN** si contano le card
- **THEN** è arrivata da sola

#### Scenario: messaggio rilanciato con l'id del proprietario
- **GIVEN** un turno «Regia: …», il risveglio dopo il limite d'uso, o un turno senza chiave d'invio, tutti con l'id del proprietario
- **WHEN** si contano le card
- **THEN** la card è non attribuibile, non «con firma di persona»

#### Scenario: chat più un passaggio senza firma
- **GIVEN** una card toccata da una chat e da un passaggio non attribuibile
- **WHEN** si contano le card
- **THEN** è non attribuibile e non entra in «senza nessuna persona»
