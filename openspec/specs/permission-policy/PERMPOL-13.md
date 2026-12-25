### Requirement: PERMPOL-13 — Cartelle protette e file di credenziali restano fuori dagli agenti

La regola ferma **errori e abitudini** di un agente. NON SHALL essere presentata
come una sandbox: un programma scritto apposta per aggirarla passa. Non sono
coperti: Codex e OpenCode avviati nei pannelli di terminale, i programmi e gli
script che un comando lancia, il testo codificato (per esempio base64), i motori
che non chiedono permessi e non hanno hook.

Le rotte che consegnano file (contenuto, media, anteprima, ricerca) SHALL
rifiutare una voce protetta anche dentro un progetto aperto e anche raggiunta
da un collegamento. Il codice dentro `sed`, `awk` e `perl` NON SHALL essere letto
come un glob. Un comando che stampa solo nomi (`ls -d`, `find -type d`) SHALL
passare.

La regola sui comandi SHALL avere un interruttore. Spegnerlo SHALL essere solo
della persona; un agente NON SHALL poter creare il file che lo rappresenta.
Spento, i comandi non sono giudicati; gli strumenti di file e le rotte restano
protetti.

L'hook SHALL partire senza leggere il `bunfig.toml` del progetto.

#### Scenario: file protetto chiesto all'API
- **GIVEN** un progetto aperto che contiene una voce protetta
- **WHEN** se ne chiede il contenuto, il media o una ricerca che lo trova
- **THEN** la voce non viene consegnata

#### Scenario: programma di un attrezzo di testo
- **WHEN** dalla home parte `perl -pe 's/=.*/=X/' f`
- **THEN** il comando passa

#### Scenario: un agente prova a spegnere la regola
- **WHEN** chiama la rotta con la sua credenziale, o prova a creare il file
- **THEN** è rifiutato

#### Scenario: bunfig rotto nel progetto
- **GIVEN** un `bunfig.toml` con un preload che non esiste
- **WHEN** l'hook giudica una lettura protetta
- **THEN** la rifiuta
