## MODIFIED Requirements

### Requirement: LAND-15 — Una card rossa in review torna da sola all'agente

Una card in review con la barra rossa sul commit che consegna (`checks_commit` =
`delivery_commit`) SHALL tornare all'agente col log del comando rosso, senza un
gesto di una persona. Il tetto SHALL essere quello di KANBAN-RECON-06: dopo 3
rimandi uguali cambia agente o modello; se la causa non cambia, o dopo 6 rimandi
senza una parola umana in mezzo, la card SHALL restare in review con un
`human_ask` che lo dice. Un rosso che non dipende dal codice segue
KANBAN-RECON-07 e NON SHALL essere un rimando.

#### Scenario: consegna dal nodo misurata rossa
- **GIVEN** una card piantata da un nodo, entrata in review, la cui barra risulta rossa
- **THEN** la spazzata SHALL portarla in lavorazione col log, e un rosso di un commit precedente NON SHALL muoverla
