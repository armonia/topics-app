## ADDED Requirements

### Requirement: KANBAN-AUTONOMY-01 — Chi è intervenuto sulle card finite

Per le card spedite dal motore e chiuse in una finestra di date, il server SHALL dire chi ha agito a ogni passaggio di stato (persona, chat, motore, non attribuibile) e la classe di ogni intervento, senza scrivere nel database. Una card con un passaggio senza firma SHALL NOT essere contata come arrivata da sola. Topics SHALL mostrare per board il conteggio degli ultimi 7 giorni.

#### Scenario: firma mancante
- **GIVEN** una card unita su main senza la nota dell'atterraggio automatico né una riga che dica chi l'ha chiesto
- **WHEN** si contano le card
- **THEN** è non attribuibile, non autonoma

#### Scenario: chat
- **GIVEN** una card rimandata da una sessione che non è la sua
- **WHEN** si contano le card
- **THEN** il passaggio porta «chat» e la classe «rimando»
