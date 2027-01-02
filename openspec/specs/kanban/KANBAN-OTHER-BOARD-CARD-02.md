### Requirement: KANBAN-OTHER-BOARD-CARD-02 — chi crea una card la può commentare e avviare anche da un'altra board

Una card aperta da una chat nasce sulla board del progetto che il suo titolo nomina (KANBAN-BOARD-BY-TITLE-01), o può essere spostata dopo. Quando la card nasce su una board diversa da quella della chat, la risposta di `create_task` SHALL dire su quale progetto sta.

La chat che ha creato la card, riconosciuta dal suo token di sessione, SHALL poterla commentare e portarla da `backlog` a `todo` anche se sta su un'altra board, e `get_task` SHALL dirglielo. Ogni altra modifica (titolo, priorità, etichette, rinvio, consegna in review, chiusura) SHALL restare rifiutata senza cambiare niente, e così per ogni altra chat e per una richiesta senza token.

#### Scenario: card nata altrove
- **GIVEN** una chat di un progetto e un altro progetto registrato di nome `lighthouse`
- **WHEN** la chat crea una card il cui titolo nomina `lighthouse`
- **THEN** la risposta SHALL dire che la card sta sul progetto `lighthouse`

#### Scenario: chi l'ha creata la avvia
- **GIVEN** una card in `backlog` su un'altra board, creata da questa chat
- **WHEN** la chat la commenta e la porta in `todo`
- **THEN** il commento SHALL essere scritto col nome della chat e la card SHALL entrare nella coda della sua board

#### Scenario: chi l'ha creata non può altro
- **WHEN** la stessa chat prova a cambiarne il titolo, a portarla in `review` o in `done`, o a rimetterla in `backlog`
- **THEN** la risposta SHALL essere 403 col motivo e la card SHALL restare com'era

#### Scenario: un'altra chat
- **WHEN** una chat che non l'ha creata, o una richiesta senza token, prova a commentarla o ad avviarla
- **THEN** la risposta SHALL essere 404 col nome del progetto e la card SHALL restare com'era

> Tests: `native/server-app/src/wire/tasks_api/other_board_tests.rs`, `native/server-mcp/tests/behaviour.rs`.
