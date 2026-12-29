### Requirement: KANBAN-SENDBACK-OPEN-01 — Un rimando del sistema si aggiunge alle richieste aperte del nodo, non le sostituisce

Quando l'ultimo messaggio del thread di una card è un rimando del sistema (rosso dei check, conflitto con main, consegna rifiutata), il testo per il nodo SHALL dire che il rimando si aggiunge alle richieste ancora aperte e non le sostituisce, e NON SHALL indicare il commento più recente come unico feedback. Ultimo messaggio è l'ultimo non firmato da un agente: una nota di avanzamento scritta dopo il rimando non lo nasconde. I commenti scritti dopo l'ultima consegna rimasta in piedi SHALL essere marcati come aperti, e il testo SHALL chiedere che la consegna risponda a ognuno: fatto, oppure non fatto e perché. Una consegna che il sistema ha rimandato indietro NON SHALL chiudere le richieste che la precedono. I commenti di sistema e le note di chi ha consegnato sulla card NON SHALL essere marcati. La regola SHALL valere nel server Bun e nel server Rust.

#### Scenario: richiesta della regia, poi il rosso della CI
- **GIVEN** un thread con una consegna, una richiesta della regia e poi il rimando per CI rossa
- **WHEN** si compone il testo per il nodo
- **THEN** la richiesta SHALL essere marcata come ancora aperta
- **AND** il testo SHALL dire che il rimando si aggiunge alle richieste aperte

#### Scenario: due rossi di fila
- **GIVEN** una richiesta, un rosso, una consegna che cura solo il rosso e un secondo rosso
- **WHEN** si compone il testo per il nodo
- **THEN** la richiesta SHALL essere ancora marcata come aperta

#### Scenario: parola di una persona dopo il rosso
- **GIVEN** un commento di una persona scritto dopo il rimando
- **WHEN** si compone il testo per il nodo
- **THEN** il testo SHALL leggersi come prima, senza marcature

> Tests: `server/services/node-run-brief.test.ts`, `native/server-fleet/src/nodes/run_brief.rs`.
