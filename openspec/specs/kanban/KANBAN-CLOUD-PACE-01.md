### Requirement: KANBAN-CLOUD-PACE-01 — Il freno di ritmo del cloud vale per account, e scelta e freno guardano lo stesso

Un account che brucia la sua settimana più in fretta del ritmo permesso SHALL essere saltato, e il lavoro SHALL andare al primo account aperto sotto ritmo, nell'ordine della rotazione. Il cloud SHALL fermarsi solo quando tutti gli account aperti e misurati sono sopra ritmo, e il motivo SHALL dirlo per ciascuno. L'avvio della sessione SHALL leggere lo stesso ritmo del freno: una card normale NON SHALL partire su un account sopra ritmo. Una card ad alta priorità o di un cliente passa comunque, prima sugli account sotto ritmo. Un ritmo non leggibile NON SHALL fermare nulla.

#### Scenario: un account sopra ritmo e uno sotto
- **GIVEN** il primo account della rotazione sopra ritmo e il secondo sotto
- **WHEN** una card normale va sul cloud
- **THEN** il freno SHALL lasciarla passare e la sessione SHALL aprirsi sul secondo

#### Scenario: tutti sopra ritmo
- **GIVEN** tutti gli account aperti sopra ritmo
- **THEN** la card normale SHALL aspettare, con il ritmo di ciascun account nel motivo

#### Scenario: un solo account aperto, sopra ritmo
- **GIVEN** un solo account nella rotazione, sopra ritmo, e un altro sotto ma fuori dalla rotazione
- **THEN** la card normale SHALL aspettare

> Tests: `server/usage/cloud-pace.test.ts`, `server/providers/claude-cloud/node-pace-rotation.test.ts`.
