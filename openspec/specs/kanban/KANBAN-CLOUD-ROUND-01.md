### Requirement: KANBAN-CLOUD-ROUND-01 — Una sessione cloud si riprende solo dentro il giro in cui è partita

Quando il dispatcher chiede una corsa cloud per una card che ha già una sessione salvata e non consegnata, il nodo cloud SHALL riprendere quella sessione soltanto se è partita nel giro in corso. Il giro si apre all'ultima entrata o uscita della card dalla review, o all'ultimo rimando del sistema, contati solo sulle righe che questa board data col proprio orologio. Una sessione partita prima SHALL essere fermata e al suo posto SHALL nascerne una nuova, col testo che la card ha adesso: la card può essere passata da un altro nodo, essere stata consegnata là e rimandata, e la vecchia sessione lavora ancora sul testo di prima. Un riavvio del server senza consegne né rimandi SHALL riprendere la stessa sessione, e una consegna già riferita SHALL restare rileggibile.

#### Scenario: rimando dopo una consegna da un altro nodo
- **GIVEN** una sessione cloud avviata per la card, un riavvio, una consegna da un altro nodo e un rimando
- **WHEN** il dispatcher chiede una nuova corsa cloud
- **THEN** la vecchia sessione SHALL essere fermata
- **AND** la corsa SHALL avere un `runId` nuovo e il prompt SHALL portare il testo del rimando

#### Scenario: riavvio senza rimando
- **GIVEN** una sessione cloud avviata per la card e un riavvio del server
- **WHEN** il dispatcher chiede di nuovo la corsa
- **THEN** la stessa sessione SHALL essere ripresa

> Tests: `server/providers/claude-cloud/node.test.ts`, `server/services/node-run-brief.test.ts`, `server/services/task-dispatcher-remote-node-launch.test.ts`.
