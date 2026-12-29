### Requirement: PERMPOL-09 - Il revisore confronta le cartelle per il posto in cui portano

Il revisore SHALL presentare al modello la cartella di lavoro e i percorsi degli strumenti su file (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Read`, `Glob`, `Grep`, `LS`) nel posto in cui portano davvero, collegamenti e giunzioni seguiti, in TypeScript e in Rust. Dove la grafia cambia, ciò che l'agente ha scritto SHALL restare visibile (`written_as`, e per la cartella una riga che dice che le due grafie sono una). Una cartella e il suo collegamento SHALL così leggersi come un posto solo, e un collegamento che porta fuori dalla cartella SHALL leggersi fuori.

#### Scenario: cartella nominata con un collegamento
- **GIVEN** una cartella di lavoro che il server nomina attraverso un collegamento e una CLI che scrive col percorso vero
- **WHEN** il revisore giudica la scrittura di un file nella cartella
- **THEN** il modello legge file e cartella con la stessa grafia

#### Scenario: collegamento che esce
- **GIVEN** un collegamento dentro la cartella di lavoro che porta a una cartella esterna
- **WHEN** il revisore giudica una scrittura attraverso di esso
- **THEN** il modello legge il percorso esterno, fuori dalla cartella
