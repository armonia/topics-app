### Requirement: GATE-48 — La selezione delle prove e2e in coda osserva soltanto, e nel dubbio tiene la suite intera

Ogni gruppo della coda SHALL far girare il tier e2e intero finché la variabile del repository `E2E_QUEUE_SELECT` non
vale `1`; oggi non è impostata. Dopo le shard il job `e2e-shadow`, che non decide nessun verdetto e che nessun job
aspetta, SHALL calcolare la selezione sul diff del gruppo (`scripts/e2e-queue-select.ts`) e registrare su `ci-state`
(`e2e-selection.json`) quante prove avrebbe saltato e quali rosse erano fra le saltate.

La selezione SHALL ridurre solo quando ogni file del diff è documentazione, una prova unitaria, una spec cambiata o un
modulo di `client/src/components/` legato a delle spec. Server, `shared/`, configurazione, workflow, aiutanti e2e,
stili, hook, stato, un componente cancellato, un componente del guscio (`components/Layout/`) o che ne compone altri 8 o
più, uno che nessuna spec raggiunge, e qualsiasi altro file SHALL dare la suite intera. Una selezione ridotta SHALL
tenere lo smoke e ogni spec che non nomina nessun testid del client. Con la variabile accesa il push su main SHALL NOT
ereditare il verde della coda: la suite intera gira dopo l'unione.

Le condizioni per accendere stanno in `docs/e2e-queue-selection.md`: nessuna è sostituita dal codice.

#### Scenario: diff sul server
- **WHEN** il diff di un gruppo contiene un file sotto `server/`
- **THEN** la selezione SHALL essere la suite intera

#### Scenario: diff su un contenitore
- **WHEN** il diff cambia `ChatPane.tsx` o la barra delle schede
- **THEN** la selezione SHALL essere la suite intera

#### Scenario: interruttore spento
- **GIVEN** `E2E_QUEUE_SELECT` non impostata
- **WHEN** un gruppo della coda calcola il piano delle shard
- **THEN** il piano SHALL essere il tier intero

#### Scenario: rosso fra le saltate
- **WHEN** una prova fallisce in una spec che la selezione avrebbe lasciato fuori
- **THEN** il registro dell'osservazione SHALL nominarla
