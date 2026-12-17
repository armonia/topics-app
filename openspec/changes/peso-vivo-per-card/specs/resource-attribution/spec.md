# Delta: resource-attribution — la misura del peso di una card dichiara quanto costa

## ADDED Requirements

### Requirement: RES-ATTR-14 — Il peso di una card si legge dalla tabella che c'è già, e il suo costo è misurato e pubblicato

Il peso vivo di una card SHALL essere letto dalla tabella dei processi della sonda della
flotta, senza un `ps` proprio. Un processo SHALL essere della card la cui cartella
contiene il suo cwd, o della card del padre. Il misuratore SHALL pubblicare il proprio
tempo come quota di un core, sotto l'1%. La rete senza contatore per processo SHALL
essere dichiarata non misurata.

#### Scenario: un processo che cambia cartella
- **GIVEN** il turn host di una card con cwd nella sua worktree, e un suo figlio con cwd in una cartella temporanea
- **THEN** entrambi SHALL contare nel peso della card

#### Scenario: il server nella cartella di una board
- **GIVEN** il server con cwd nella cartella di una card in volo
- **THEN** il server NON SHALL contare nel peso di quella card

#### Scenario: nessuna card in volo
- **GIVEN** nessuna card locale in volo
- **THEN** il misuratore NON SHALL campionare

#### Scenario: la rete
- **WHEN** il misuratore legge una card
- **THEN** ogni lettura SHALL portare la rete come non misurata, mai come zero

#### Scenario: il costo dichiarato
- **WHEN** il misuratore ha fatto almeno due campioni
- **THEN** la lettura SHALL portare la sua quota di un core e il campione più lento
