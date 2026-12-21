### Requirement: KANBAN-NODE-PUBLISH-BLOCK-01 — Una macchina che non pubblica il ramo è esclusa per quel repository

Una card tornata da un nodo (o dal cloud) senza ramo e senza commit SHALL essere rimessa in coda (todo) con una nota,
non portata in review. La macchina SHALL restare esclusa dalla scelta per lo stesso progetto per un'ora, così la card
successiva dello stesso repository va a un'altra macchina; scaduta l'ora la macchina torna una scelta. Dopo 3 rimesse in
coda la card SHALL arrivare in review col motivo.

#### Scenario: card tornata senza ramo
- **GIVEN** una card su un nodo che torna senza ramo e senza commit
- **WHEN** il dispatcher legge la consegna
- **THEN** la card torna in coda con una nota e passa a un'altra macchina; il nodo è escluso per quel progetto

> Tests: `server/services/task-dispatcher-node-publish-block.test.ts`.
