### Requirement: CHROME-UNDER-05 — La storia di un terminale continua dietro la barra

Le righe del terminale SHALL restare intere sotto la barra: stesso numero di righe per il
programma, cursore e ultima riga visibili. Dietro la barra SHALL continuare la storia, con
le righe che vengono subito prima della prima visibile, anche mentre si scorre indietro.
In un terminale appena aperto e sotto un programma a schermo intero NON SHALL esserci niente.

#### Scenario: la storia
- **GIVEN** un terminale con più righe di quante ne mostra
- **THEN** dietro la barra c'è la riga prima della prima visibile

#### Scenario: un programma a schermo intero
- **GIVEN** vim aperto
- **THEN** la sua prima riga è intera e dietro la barra non c'è niente
- **WHEN** si esce
- **THEN** la storia torna
