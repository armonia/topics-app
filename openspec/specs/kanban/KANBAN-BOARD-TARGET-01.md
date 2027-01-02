### Requirement: KANBAN-BOARD-TARGET-01 — La board indicata in creazione e spostamento è una board vera
`POST /api/boards/:projectId/tasks` e `POST /api/boards/:projectId/tasks/:taskId/move` SHALL controllare la board di destinazione quando l'host sa elencare i progetti. L'id di un progetto passa; un nome breve (il nome della cartella) che corrisponde a un solo progetto SHALL essere tradotto nel suo id; un nome che non corrisponde a nessun progetto, o a più d'uno, SHALL ricevere HTTP 400 con l'elenco delle board possibili, senza creare né spostare nulla. I valori speciali (`_auto`, `_none`) restano validi, come una board senza cartella che ha impostazioni proprie.

In ogni rotta `/api/boards/:projectId/...` della board, in lettura come in scrittura, l'id di riga di un progetto (`projects.id`) SHALL indicare la board di quel progetto. Le card rimaste scritte sotto l'id di riga SHALL essere portate su quella board alla prima richiesta che lo usa.

#### Scenario: nome breve di un solo progetto
- **GIVEN** un progetto in una cartella `topics-app`
- **WHEN** una card viene creata o spostata indicando `topics-app`
- **THEN** la card sta sulla board `topics-app-<hash>` del progetto

#### Scenario: nome inesistente o ambiguo
- **WHEN** la destinazione è un nome che nessun progetto ha, o che ne hanno due
- **THEN** la risposta è 400 con le board possibili e nessuna card nasce o si muove

#### Scenario: card automatiche con l'id di riga del progetto
- **GIVEN** la board delle allerte è impostata con l'id del progetto e non della sua board
- **WHEN** un controllo di sicurezza apre una card
- **THEN** la card sta sulla board `<cartella>-<hash>` del progetto

#### Scenario: la stessa card per id di riga, in creazione e in lettura
- **GIVEN** un progetto registrato
- **WHEN** una card viene creata con `POST /api/boards/<id di riga>/tasks`
- **THEN** `GET` e `PATCH` con lo stesso id di riga la trovano sulla board `<cartella>-<hash>`
