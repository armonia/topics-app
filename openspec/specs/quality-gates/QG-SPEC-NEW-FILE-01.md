### Requirement: QG-SPEC-NEW-FILE-01 - Un requisito nuovo sta nel suo file, non in fondo alla spec.md

Un requisito nuovo SHALL essere scritto in `openspec/specs/<capability>/<ID>.md`, un file per requisito; `check:spec-append` SHALL fallire se una PR aggiunge un `### Requirement:` nuovo a una `openspec/specs/<capability>/spec.md`. Modificare un requisito già presente in `spec.md` resta libero. Il motivo: due card che aggiungono in fondo allo stesso file vanno in conflitto nella coda di merge (GitHub non applica `merge=union`), mentre due file con nomi diversi non si toccano mai. `check:req-ids` e `check:spec-coverage` leggono ogni `.md` della capability.

#### Scenario: due card aggiungono requisiti diversi
- **GIVEN** due rami da main, ciascuno con un file `openspec/specs/kanban/<ID>.md` diverso
- **WHEN** il secondo viene unito sopra main che contiene già il primo
- **THEN** `git merge-tree` esce 0 e il risultato contiene entrambi i requisiti interi

#### Scenario: requisito accodato a spec.md
- **GIVEN** una PR che aggiunge `### Requirement: KANBAN-X-01` in fondo a `openspec/specs/kanban/spec.md`
- **WHEN** gira `check:spec-append`
- **THEN** esce 1, nomina l'id e il file `openspec/specs/kanban/KANBAN-X-01.md` dove scriverlo

> Tests: `scripts/check-spec-append.test.ts`.
