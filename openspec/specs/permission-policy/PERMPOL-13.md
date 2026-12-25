### Requirement: PERMPOL-13 — Cartelle protette e file di credenziali restano fuori dagli agenti

La regola ferma **errori e abitudini** di un agente. NON SHALL essere presentata
come una sandbox: un programma scritto apposta per aggirarla passa. Non sono
coperti: Codex e OpenCode avviati nei pannelli di terminale, i programmi e gli
script che un comando lancia, il testo codificato (per esempio base64), i motori
che non chiedono permessi e non hanno hook.

Ogni ingresso che consegna, copia o sposta file (contenuto, media, anteprima,
ricerca, copia, spostamento, contenuto git, caricamento nel browser, file di
contesto) SHALL passare dallo stesso controllo, anche dentro un progetto aperto e
anche attraverso un collegamento.

Del codice di `sed`, `awk` e `perl` SHALL essere letta come regex, e non come
glob, **una sola parola**: per sed e awk il programma tra apici quando nessuna
opzione ne porta uno; per perl una sola sostituzione semplice. `ls -d` e
`find -type d` passano solo quando sono l'unico comando della riga.

Non esiste un interruttore: la regola si toglie con un rilascio. Un errore nel
leggere il disco NON SHALL spegnerla.

L'hook SHALL partire senza leggere il `bunfig.toml` del progetto.

#### Scenario: file protetto chiesto all'API
- **GIVEN** un progetto aperto che contiene una voce protetta
- **WHEN** se ne chiede il contenuto, il media o una ricerca che lo trova
- **THEN** la voce non viene consegnata

#### Scenario: programma di un attrezzo di testo
- **WHEN** dalla home parte `perl -pe 's/=.*/=X/' f`
- **THEN** il comando passa

#### Scenario: cartella della home illeggibile
- **WHEN** la cartella di Topics ha permessi 000, o contiene un ciclo di collegamenti
- **THEN** la lettura di una credenziale resta rifiutata

#### Scenario: nomi che finiscono in un altro comando
- **WHEN** `find -type d` o `ls -d` passano i nomi a un altro comando
- **THEN** la riga è giudicata per intero e rifiutata se porta a una voce protetta

#### Scenario: bunfig rotto nel progetto
- **GIVEN** un `bunfig.toml` con un preload che non esiste
- **WHEN** l'hook giudica una lettura protetta
- **THEN** la rifiuta
