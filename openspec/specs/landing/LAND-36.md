### Requirement: LAND-36 — Una card superata può chiudere la PR tenendo il ramo su origin

Un'approvazione con `superseded: true` e `keepBranch: true` SHALL chiudere le
pull request aperte della card e NON SHALL cancellare su origin nessuno dei suoi
rami di consegna. La richiesta SHALL restare sulla card: anche le pulizie
successive, compresa l'archiviazione, SHALL lasciare quei rami. Senza
`keepBranch` l'approvazione superata SHALL chiudere le pull request e cancellare
i rami come prima. La ricevuta sulla card SHALL dire che il ramo resta.

#### Scenario: superata con richiesta di tenere il ramo
- **GIVEN** una card in review con un ramo su origin e la sua pull request aperta
- **WHEN** viene approvata con `superseded` e `keepBranch`, e poi archiviata
- **THEN** la pull request SHALL risultare chiusa e il ramo SHALL restare su origin

> Tests: `native/server-tasks-api/tests/keep_branch.rs`, `native/server-review/tests/keep_branch.rs`,
> `native/server-tasks-api/parity.test.ts`, `server/routes/tasks.delivery-sweep.test.ts`.
