### Requirement: KANBAN-CLOUD-PACE-01 — L'account cloud si sceglie a ogni partenza fra tutti, per margine reale

A ogni sessione cloud nuova il server SHALL scegliere fra tutti gli account aperti (login valido, quota di 5 ore e settimanale disponibile, sotto ritmo), con letture vecchie al più di un minuto. SHALL vincere quello con più margine: quota settimanale rimasta per ora fino al suo rinnovo, divisa per le sessioni vive su quell'account più una, partenze in volo comprese. La priorità dell'account vale solo come spareggio. Un account sopra ritmo, o che ci andrebbe con le sessioni partite da meno di 30 minuti, NON SHALL ricevere una card normale. Un account con uso non misurabile NON SHALL essere preferito né aprire un cloud fermo per gli altri. Il freno della coda SHALL essere la stessa scelta: il cloud si ferma solo se nessun account è utilizzabile, e il motivo SHALL dire il perché di ciascuno e quando il primo si riapre. Una card ad alta priorità o di un cliente passa comunque, per ultimo anche sugli account trattenuti. Se nessun uso è misurabile vale l'ordine della rotazione.

#### Scenario: sei partenze su tre account
- **GIVEN** tre account con 60, 40 e 20 punti rimasti e lo stesso rinnovo
- **WHEN** partono sei sessioni di fila
- **THEN** SHALL distribuirsi 3, 2 e 1

#### Scenario: un account sopra ritmo e uno sotto
- **GIVEN** il primo account sopra ritmo e il secondo sotto
- **THEN** il freno SHALL lasciar passare la card e la sessione SHALL aprirsi sul secondo

#### Scenario: due partenze insieme sull'ultimo margine
- **GIVEN** un account con margine per una sola sessione nuova
- **WHEN** due partenze sono contemporanee
- **THEN** una sola SHALL andare su quell'account

#### Scenario: un account si esaurisce
- **WHEN** la sua quota arriva al limite fra una partenza e l'altra
- **THEN** la partenza dopo NON SHALL sceglierlo

#### Scenario: nessuno utilizzabile
- **GIVEN** ogni account sopra ritmo o con una finestra esaurita
- **THEN** la card normale SHALL aspettare, col motivo di ciascuno e l'ora della prima riapertura

> Tests: `server/usage/cloud-pace.test.ts`, `server/providers/claude-cloud/node-pace-rotation.test.ts`.
