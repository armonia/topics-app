### Requirement: LAND-32 — Il land non resetta un worktree vivo che l'agente ha mosso

Quando il land annulla la fusione di riallineamento nel worktree vivo di un agente, SHALL farlo solo se il worktree è ancora sul ramo, senza rebase in corso, e HEAD è la fusione del land. Le modifiche non committate NON SHALL andare perse. Altrimenti la fusione resta dov'è e il motivo del mancato land SHALL dire perché.

#### Scenario: rebase in corso durante il cancello rosso
- **GIVEN** un ramo indietro nel worktree vivo, e una rebase avviata mentre i cancelli girano
- **WHEN** un cancello esce rosso
- **THEN** il worktree SHALL restare intatto, la rebase SHALL potersi completare e la card SHALL dire che c'è una rebase in corso

#### Scenario: commit aggiunto sopra la fusione
- **WHEN** l'agente committa mentre i cancelli girano e il cancello esce rosso
- **THEN** il commit SHALL restare sul ramo

#### Scenario: modifica non committata
- **WHEN** l'agente modifica un file mentre i cancelli girano e il cancello esce rosso
- **THEN** la fusione SHALL essere annullata e la modifica SHALL restare

> Test: `server/services/task-automerge-realign-gates.test.ts`.
