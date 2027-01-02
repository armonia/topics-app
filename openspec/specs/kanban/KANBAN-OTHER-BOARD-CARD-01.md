### Requirement: KANBAN-OTHER-BOARD-CARD-01 — una card di un altro progetto si legge dalla chat, e non si scrive

Quando `get_task` riceve l'id (intero o breve) di una card che sta sulla board di un altro progetto, la risposta SHALL essere la card intera, archiviata compresa: titolo, stato, descrizione e thread, col nome del progetto in `otherProject`, e lo strumento SHALL dire all'agente che cosa può farci da lì (chi non l'ha creata: solo leggerla). Un id che non esiste da nessuna parte SHALL restare «task not found».

La lettura SHALL NOT allargare i permessi: modificare, spostare, commentare, etichettare, rimandare o passare a una persona una card di un altro progetto dalla chat SHALL essere rifiutato, senza cambiare niente. Chi prova a modificarla o commentarla SHALL leggere su quale progetto sta. L'unica eccezione è la chat che l'ha creata (KANBAN-OTHER-BOARD-CARD-02).

#### Scenario: card chiusa in un altro progetto
- **GIVEN** una card `done` sulla board di un altro progetto
- **WHEN** l'agente chiama `get_task` con il suo id
- **THEN** la risposta SHALL dare il contenuto della card, lo stato `done` e il nome del progetto

#### Scenario: scrivere su una card di un altro progetto
- **GIVEN** una card sulla board di un altro progetto, creata da un'altra chat
- **WHEN** l'agente prova a modificarla, commentarla, etichettarla o rimandarla
- **THEN** la risposta SHALL essere 404 e la card SHALL restare com'era

#### Scenario: id inesistente
- **WHEN** l'agente chiama `get_task` con un id che nessuna card ha
- **THEN** la risposta SHALL essere 404 «task not found»

> Tests: `native/server-tasks-api/src/other_board.rs`, `native/server-app/src/wire/tasks_api/other_board_tests.rs`.
