## ADDED Requirements

### Requirement: MACHINE-40 — Ogni card ha un albero di processi anche senza check

Un processo il cui cwd sta dentro il worktree di una card SHALL essere attribuito a quella card insieme ai suoi discendenti, con o senza check in corso; il server SHALL NOT essere attribuito a nessuna card. Il chip della card SHALL mostrare la memoria maggiore fra l'albero dei check e l'albero del worktree.

#### Scenario: card a riposo
- **GIVEN** il turn host di una card in esecuzione nel suo worktree e nessun check
- **WHEN** il campionatore legge la macchina
- **THEN** la card ha un albero con il turn host e i processi che ha avviato

#### Scenario: worktree annidati
- **GIVEN** un processo dentro due worktree annidati
- **WHEN** si attribuisce
- **THEN** è della card del worktree più profondo

### Requirement: MACHINE-41 — CPU, disco e rete con un campionamento unico dal costo dichiarato

CPU e disco per card SHALL essere tassi fra due campioni dello stesso campionatore unico, senza processi di monitoraggio per card. La rete SHALL essere letta per interfaccia, per l'intera macchina, e SHALL NOT essere divisa fra le card. Ogni campione SHALL misurare il proprio costo e dichiararlo nel payload.

#### Scenario: tassi
- **GIVEN** due campioni a 10 s di distanza e un processo che ha usato 15 s di CPU
- **WHEN** si legge la card
- **THEN** la CPU della card è 150%

#### Scenario: costo
- **GIVEN** un campione
- **WHEN** si legge il payload
- **THEN** porta i ms del campione, la mediana, i processi letti e la quota di un core

### Requirement: MACHINE-42 — I check pesanti stanno fuori dal Mac sotto una soglia misurata

Un check SHALL restare locale solo se il suo picco mediano misurato è sotto la soglia; unit, e2e e build non ancora misurati SHALL contare come pesanti. Un check pesante SHALL passare alla riga CI del suo tipo solo se la board la dichiara, e senza quella riga SHALL restare locale.

#### Scenario: unit non misurato, board con la riga unit-ci
- **GIVEN** una consegna con i test dei file toccati e la riga `unit-ci`
- **WHEN** parte il giro dei check
- **THEN** il comando locale non parte, il verdetto viene dalla CI e la card dice perché

#### Scenario: misurato leggero
- **GIVEN** tre giri completati con picco mediano 0,35 GB
- **WHEN** parte il giro
- **THEN** il comando gira qui

### Requirement: MACHINE-43 — Il peso della coda dei test si vede

La capacità di dispatch SHALL portare i check pesanti locali con il loro albero attuale e quelli passati alla CI, e la board SHALL mostrarne numero e memoria locale finché la coda non è vuota.

#### Scenario: chip della coda
- **GIVEN** un check locale da 1,4 GB e uno in CI
- **WHEN** la board disegna la barra
- **THEN** il chip mostra `Test 2 · 1.4 GB`
