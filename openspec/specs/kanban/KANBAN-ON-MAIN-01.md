### Requirement: KANBAN-ON-MAIN-01 — Una card in coda il cui lavoro è già in main si chiude, non riparte

Prima di avviare un agente su una card che porta già una consegna, il distributore
SHALL chiedere a git se quella consegna, ogni commit del suo ramo compreso, è già
in main. Se lo è, la card SHALL chiudersi con il motivo scritto e nessun agente
SHALL partire. Se manca anche un solo commit, oppure git non sa rispondere, la card
SHALL partire come prima. Una card rimessa in coda da una persona, o riaperta
perché main è rosso, SHALL partire sempre.

#### Scenario: consegna unita mentre la card era in coda
- **GIVEN** una card in Todo la cui consegna è già tutta in main
- **WHEN** arriva il suo turno
- **THEN** la card passa a fatta e nessun agente parte

#### Scenario: un commit in più sul ramo
- **GIVEN** la stessa card, con un commit del ramo che main non ha
- **THEN** l'agente parte

> Tests: `native/server-app/src/wire/landing/tests/standing.rs`.
