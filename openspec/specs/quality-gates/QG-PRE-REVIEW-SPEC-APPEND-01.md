### Requirement: QG-PRE-REVIEW-SPEC-APPEND-01 - Il giro pre-review esegue anche check:spec-append

Il giro di check pre-review del server SHALL eseguire `check:spec-append` quando il checkout dichiara lo script, oltre a `gates:fast`, così un requisito accodato a una `spec.md` rende il pre-review rosso invece di passare e fallire in CI come «overlap». Un checkout senza lo script non lo riceve.

#### Scenario: requisito accodato a spec.md
- **GIVEN** un ramo che aggiunge `### Requirement:` in fondo a `openspec/specs/<capability>/spec.md`
- **WHEN** gira il giro pre-review con i check propri del checkout
- **THEN** `check:spec-append` esce 1 e il verdetto è rosso

> Tests: `server/services/review-checks.spec-append.test.ts`.
