### Requirement: KANBAN-CLOUD-RECHECK-01 — Il cloud spento rilegge le credenziali a ogni battito, una lettura sola e mai in raffica

Finché il cloud è spento perché le credenziali non si leggono, il battito SHALL rileggerle al massimo una volta per battito; appena la lettura riesce il cloud SHALL tornare acceso con la sua riga, senza riavvio. Dopo una risposta «bloccato» del portachiavi NON SHALL esserci alcuna lettura per un minuto.

#### Scenario: la prima lettura fallisce, la seconda riesce
- **GIVEN** il cloud spento all'avvio perché la lettura è fallita
- **WHEN** al battito dopo la lettura riesce
- **THEN** il cloud SHALL essere acceso senza riavvio

#### Scenario: la lettura fallisce sempre
- **GIVEN** una lettura che fallisce sempre
- **THEN** SHALL esserci al più una chiamata per battito, e nessuna nel minuto dopo una risposta «bloccato»

> Tests: `server/providers/claude-cloud/gate.test.ts`.

