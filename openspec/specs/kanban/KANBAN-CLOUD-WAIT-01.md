### Requirement: KANBAN-CLOUD-WAIT-01 — Una card su Cloud Claude che deve aspettare torna in attesa, non in review

Una sessione cloud non ha `wait_for_condition`: il suo primo messaggio SHALL dirle come dichiarare un'attesa, cioè con `TOPICS-WAIT <minuti>: <motivo>` come ULTIMA riga del messaggio di chiusura. Una sessione finita bene con quella riga SHALL essere riferita come `todo` con chip `waiting`, col motivo, i minuti e il ramo spinto, e non come consegna. La card SHALL andare in `todo` con l'attesa dell'agente (KANBAN-AGENT-WAIT-01) e SHALL tenere il ramo, così la sessione successiva parte da quello. Senza la riga, o con la riga seguita da altro testo, il ramo pubblicato SHALL essere consegnato come prima. Un'attesa il cui lavoro non è arrivato su origin (push rifiutato, origin muto, più rami possibili) SHALL restare l'errore di prima. La regola SHALL valere nel server Bun e in quello Rust.

#### Scenario: attesa dichiarata con ramo pubblicato
- **GIVEN** una sessione cloud finita che ha spinto il suo ramo e chiude con `TOPICS-WAIT 40: <motivo>`
- **WHEN** il nodo cloud la riferisce
- **THEN** il report SHALL essere `todo` + `waiting` col motivo, 40 minuti e il ramo
- **AND** la card SHALL aspettare 40 minuti e tenere quel ramo

#### Scenario: nessuna attesa
- **GIVEN** una sessione cloud finita che ha spinto il suo ramo senza dichiarare attese
- **THEN** il report SHALL essere `review` + `delivered`

> Tests: `server/providers/claude-cloud/node-declared-wait.test.ts`, `server/services/task-dispatcher-remote-node-wait.test.ts`, `native/server-remote-agents/tests/cloud_resume.rs`, `native/server-dispatcher/parity-remote.test.ts`.
