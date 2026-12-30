### Requirement: KANBAN-PUBLISHED-BRANCH-01 — Una cura su un ramo mai pubblicato torna all'autore prima della revisione

Il passaggio in `review` chiesto da un agente SHALL essere rifiutato
(`review_needs_published_branch`) quando il riassunto o i commenti del turno
citano un commit che sta solo su un ramo di un altro repo, quel ramo non esiste
su `origin` e non ha una PR. Il rifiuto SHALL nominare commit, ramo e repo e
chiedere di pubblicare il ramo e aprire la PR. Nel dubbio la consegna SHALL
passare.

#### Scenario: ramo mai pubblicato

- **GIVEN** un commit citato che sta solo su un ramo assente da `origin` e senza PR
- **WHEN** l'agente chiede `review`
- **THEN** la card non ci va, e nessuna revisione parte

#### Scenario: il ramo si vede, o non si sa

- **GIVEN** lo stesso commit, ma il ramo ha una PR, o sta su `origin`, oppure
  `origin` o GitHub non rispondono
- **WHEN** l'agente chiede `review`
- **THEN** la card ci va; dove il rilievo `sha-off-main` già esisteva resta una nota

> Tests: `server/services/deliveryReportChecks.test.ts`, `server/routes/tasks.unpublished-branch-gate.test.ts`.
