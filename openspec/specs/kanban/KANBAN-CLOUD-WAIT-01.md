### Requirement: KANBAN-CLOUD-WAIT-01 — Una card su Cloud Claude che deve aspettare torna in attesa, non in review

Una sessione cloud non ha `wait_for_condition`: il suo primo messaggio SHALL dirle come dichiarare un'attesa, cioè con `TOPICS-WAIT <minuti>: <motivo>` come ULTIMA riga del messaggio di chiusura. Una sessione finita bene con quella riga SHALL essere riferita come `todo` con chip `waiting`, col motivo, i minuti e il ramo spinto, e non come consegna. La card SHALL andare in `todo` con l'attesa dell'agente (KANBAN-AGENT-WAIT-01) e SHALL tenere il ramo, così la sessione successiva parte da quello. Senza la riga, o con la riga seguita da altro testo, il ramo pubblicato SHALL essere consegnato come prima. Un'attesa il cui lavoro non è arrivato su origin (push rifiutato, origin muto, più rami possibili) SHALL restare l'errore di prima. Una consegna da un nodo su un ramo senza commit oltre main che chiede a parole di rimettere la card in attesa SHALL avere lo stesso esito, con le sue prime parole come motivo, e il commit di main su cui sta il ramo SHALL non essere scritto come consegna. SHALL andare in review come prima se il ramo ha commit, se la consegna chiede anche di chiudere la card o se lascia una domanda aperta a una persona.

#### Scenario: attesa dichiarata con ramo pubblicato
- **GIVEN** una sessione cloud finita che ha spinto il suo ramo e chiude con `TOPICS-WAIT 40: <motivo>`
- **WHEN** il nodo cloud la riferisce
- **THEN** il report SHALL essere `todo` + `waiting` col motivo, 40 minuti e il ramo
- **AND** la card SHALL aspettare 40 minuti e tenere quel ramo

#### Scenario: nessuna attesa
- **GIVEN** una sessione cloud finita che ha spinto il suo ramo senza dichiarare attese
- **THEN** il report SHALL essere `review` + `delivered`

#### Scenario: l'attesa chiesta solo a parole, senza commit
- **GIVEN** un nodo che consegna un ramo identico a main e scrive «La card va rimessa in attesa»
- **WHEN** la consegna arriva
- **THEN** la card SHALL essere `todo` + `waiting` col motivo, senza revisione
- **AND** una consegna di sola analisi sullo stesso ramo SHALL andare in review

> Tests: `native/server-remote-agents/tests/cloud_resume.rs`, `native/server-dispatcher/tests/remote_timers.rs`.
