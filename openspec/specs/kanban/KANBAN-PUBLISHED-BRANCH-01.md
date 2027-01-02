### Requirement: KANBAN-PUBLISHED-BRANCH-01 — Una cura su un ramo mai pubblicato torna all'autore prima della revisione

Il passaggio in `review` chiesto da un agente SHALL essere rifiutato
(`review_needs_published_branch`) quando il riassunto o i commenti del turno
citano un commit che sta solo su un ramo di un altro repo, quel ramo non esiste
su `origin` e non ha una PR. Lo stesso SHALL valere per un ramo citato col solo
nome, quando la card non ha commit suoi e il ramo sta in una cartella delle sue
righe `dir:`. Il rifiuto SHALL nominare ramo e repo, col commit se è citato, e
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

#### Scenario: il ramo citato senza commit

- **GIVEN** una card senza commit suoi, la riga `dir:` di un altro repo, e una
  consegna che nomina un ramo di quel repo assente da `origin` e senza PR
- **WHEN** l'agente chiede `review`
- **THEN** la card non ci va e il rifiuto nomina il ramo; ci va se il ramo è su
  `origin`, è già nel main locale, o `origin` non risponde

> Tests: `native/server-landing/src/records/claims.rs`, `native/server-landing/src/records/report_checks.rs`.
