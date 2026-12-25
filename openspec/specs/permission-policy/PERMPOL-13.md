### Requirement: PERMPOL-13 — Cartelle protette e file di credenziali restano fuori dagli agenti

La regola ferma **errori e abitudini** di un agente. NON SHALL essere presentata
come una sandbox: un programma scritto apposta per aggirarla passa. Non sono
coperti: Codex e OpenCode avviati nei pannelli di terminale, i programmi e gli
script che un comando lancia, il testo codificato (per esempio base64), i motori
che non chiedono permessi e non hanno hook, un collegamento creato nella stessa
riga e il codice che compone il percorso a pezzi.

Ogni ingresso che consegna, copia o sposta file (contenuto, media, anteprima,
ricerca, copia, spostamento, contenuto git, caricamento nel browser, file di
contesto) SHALL passare dallo stesso controllo, anche dentro un progetto aperto e
anche attraverso un collegamento.

Come regex, e non come glob, SHALL essere letti **solo** il programma di sed e
awk tra apici quando nessuna opzione ne porta uno, una sola sostituzione
semplice di perl e le sostituzioni semplici dopo `-e` di sed.

Un percorso scritto nel codice di `-c`/`-e` di un interprete SHALL essere letto
come quello di un heredoc. I file che un programma sed nomina (`r`, `R`, `w`,
`W`) e i confronti di `diff` contano come letture. I nomi presi da una
sostituzione in un `for`, o da `xargs -I`, valgono come nome qualunque.

`ls`, `du` e `find -maxdepth 1` SHALL passare quando la riga stampa solo a
schermo (nessuna pipe, nessun file scritto, nessun altro attrezzo che apra);
`ls -R` resta una lettura dall'alto, e nominare per intero una cartella protetta
resta vietato.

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

#### Scenario: percorso dentro il codice di un interprete
- **WHEN** `python3 -c` o `node -e` portano nel testo il percorso di un file protetto
- **THEN** la riga è rifiutata

#### Scenario: solo nomi a schermo
- **WHEN** parte `ls ~/.topics/*.json` o `du -sh ~/.topics/*`, senza pipe né redirezioni
- **THEN** il comando passa

#### Scenario: nomi che finiscono in un altro comando
- **WHEN** `ls`, `find` o un ciclo passano i nomi a un altro comando
- **THEN** la riga è giudicata per intero e rifiutata se porta a una voce protetta

#### Scenario: bunfig rotto nel progetto
- **GIVEN** un `bunfig.toml` con un preload che non esiste
- **WHEN** l'hook giudica una lettura protetta
- **THEN** la rifiuta
