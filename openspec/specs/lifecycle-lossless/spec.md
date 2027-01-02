# lifecycle-lossless Specification

## Purpose
TBD - created by archiving change ciclo-di-vita-lossless. Update Purpose after archive.

## Requirements

### Requirement: LOSSLESS-01 — Un contatore unico delle perdite del ciclo di vita

Il server SHALL avere una funzione pura in sola lettura (`countLosses`) che, dato il DB di Topics, conta turni tagliati e non ripresi, card ferme, consegne in uscita non svuotate e posti fermi con la macchina viva, ognuno con gli id che lo compongono; e un confronto (`snapshotUncommitted`/`lostUncommitted`) che dice quali file non committati di una cartella sono spariti dopo un passaggio. La barra e la misura sul DB vivo SHALL usare la stessa funzione.

#### Scenario: passaggio senza perdite
- **GIVEN** una copia del server con un turno in volo, una card lanciata su un nodo e una consegna in attesa
- **WHEN** la copia passa da riavvio pianificato, crash, stop e ripresa
- **THEN** `countLosses` SHALL dare 0 su ogni conto dopo ogni passaggio

### Requirement: LOSSLESS-02 — Una card lanciata su un nodo non resta ferma dopo un riavvio

Al boot e nel giro da 10 s, una card `in_progress` con chip `starting`, senza corsa aperta sul nodo e fuori dai lanci del processo vivo, SHALL tornare in coda col tentativo rimborsato, anche senza `interrupted_at`. Una card fissata alla macchina locale SHALL passare dal ramo locale della ripresa.

#### Scenario: riavvio durante il lancio
- **GIVEN** una card col claim su un nodo e la corsa non ancora creata
- **WHEN** il server muore (SIGTERM o SIGKILL) e riparte
- **THEN** la card SHALL tornare `todo` con la nota del riavvio e nessun tentativo consumato

### Requirement: LOSSLESS-03 — Il nodo permanente si riallinea senza togliere posti

Il giro di `node-pool` SHALL rendere il riavvio del server del nodo senza perdite (broker attivo e processi staccati che sopravvivono a `systemctl restart`) prima di fidarsene, SHALL spostare `main` del nodo sul commit del Mac appena quel commit è su origin/main (prima il nodo aspetta senza checkout, riavvio né posti toccati: start-prod non serve un `main` con commit che origin non ha, né una testa staccata), e con un nodo senza perdite SHALL riallinearsi subito a posti pieni, anche con turni in volo.

Prima di spostarsi il nodo SHALL avere già il server e la grafica di quel commit: il nodo non ha accesso a GitHub e non li può scaricare, quindi li porta il giro, e finché mancano il nodo resta sulla versione di prima coi suoi posti. Un server già partito con l'ambiente del broker SHALL NOT essere riavviato di nuovo, qualunque cosa risponda. Un nodo il cui server non risponde da 15 minuti SHALL essere detto una volta e SHALL far finire il giro in errore.

#### Scenario: nodo indietro con un turno in volo
- **GIVEN** il nodo di oggi, senza l'ambiente del broker, con turni in volo e il commit del Mac su origin/main
- **WHEN** il giro gira
- **THEN** il nodo SHALL arrivare al commit del Mac appena i turni di quel momento finiscono, e ogni riallineamento dopo SHALL avvenire subito senza abbassare i posti

#### Scenario: il server della versione nuova non è ancora pronto
- **GIVEN** un nodo fermo alla versione di prima e una versione nuova su origin/main il cui server la CI sta ancora costruendo
- **WHEN** il giro gira
- **THEN** il nodo SHALL restare sulla versione di prima coi suoi posti, e SHALL spostarsi al primo giro che gli ha consegnato server e grafica della versione nuova

#### Scenario: il server del nodo è giù
- **GIVEN** un nodo il cui server non risponde perché si sta costruendo o continua a cadere
- **WHEN** i giri passano
- **THEN** nessun giro SHALL riavviarlo, e dopo 15 minuti il giro SHALL dirlo una volta e finire in errore

### Requirement: LOSSLESS-04 — Il freno delle accensioni cede alla prova di vita

Il freno delle accensioni SHALL considerarsi chiuso quando la macchina ha un battito proprio più recente dell'ultimo fallimento e più giovane di 90 s; un veto della preparazione del nodo con battito fresco SHALL non contare come fallimento d'accensione; la preparazione SHALL provare il tunnel prima di lanciare la sveglia.

#### Scenario: falso «spento»
- **GIVEN** due fallimenti d'accensione che hanno aperto il freno
- **WHEN** il PC manda un battito
- **THEN** il PC SHALL tornare a ricevere card al giro dopo

### Requirement: LOSSLESS-06 — Il land in una cartella viva non perde e non chiede stash

Prima di toccare una cartella viva con lavoro non committato il land SHALL fotografarlo in un ref proprio, senza usare lo stash condiviso; i file in stage o modificati che il merge non tocca SHALL non fermare il land; una sovrapposizione fondibile SHALL passare; un conflitto o un non tracciato in collisione SHALL fermare il land con un codice proprio, mai `conflict`. Un non tracciato con lo stesso contenuto e gli stessi permessi di quello del ramo SHALL non essere una collisione, e il land SHALL non riscriverlo; se git non sa confrontarli SHALL restare una collisione.

#### Scenario: file in stage nella casa di un agente
- **GIVEN** una casa con 5 file in stage che il ramo non tocca
- **WHEN** la card atterra
- **THEN** il merge SHALL essere su main, i 5 file SHALL restare in stage col loro contenuto e lo stash SHALL restare com'era

#### Scenario: file non tracciati uguali a quelli della card
- **GIVEN** una cartella viva con due file non tracciati che la card mette in git, uno identico e uno diverso
- **WHEN** la card atterra
- **THEN** il land SHALL fermarsi con `untracked-collision` e nominare solo quello diverso; reso identico anche quello, SHALL passare

### Requirement: LOSSLESS-07 — jarvis-channels rientra da solo da un aggiornamento rotto

Un'installazione il cui binario nuovo non è in salute SHALL rimettere da sola in servizio la copia di prima; il ripiego del motore SHALL leggere anche le regole spostate fuori dal SOUL.

#### Scenario: binario che non parte
- **GIVEN** un binario nuovo che fallisce il controllo di salute
- **WHEN** l'installazione finisce
- **THEN** il binario in servizio SHALL essere uguale alla copia di prima e l'uscita SHALL essere 1 con «rientrato»

### Requirement: LOSSLESS-08 — Una mail tagliata riprende da sola, senza doppioni

Una mail rimasta `unknown` (server fermato a metà invio, o CLI oltre la scadenza) SHALL essere controllata nella posta inviata dell'account dopo un'attesa (scadenza della CLI più 30 s), confrontando destinatari, oggetto, ora e testo. Trovata: SHALL diventare `delivered` senza nessun invio. Assente su Gmail: SHALL ripartire una volta sola, con una transizione condizionale del registro. Assente su Exchange, stesso oggetto con un testo diverso, o stesso oggetto registrato da un'altra mail chiesta dopo: SHALL restare `unknown` senza invio, e la card SHALL dirlo una volta. Il server SHALL rimandarla al massimo una volta, e dopo una scadenza della CLI SHALL cercarla solo quando il processo che spediva e' uscito. Una ricerca fallita o illeggibile SHALL essere ritentata, mai letta come assenza.

#### Scenario: invio tagliato da uno stop
- **GIVEN** una mail `delivering` quando il server si ferma, e la posta inviata di Gmail senza quella mail
- **WHEN** il server riparte e passa l'attesa
- **THEN** la mail SHALL partire esattamente una volta e la riga SHALL essere `delivered`

### Requirement: LOSSLESS-09 — Il server dice se un riavvio adesso perde turni

`losslessRestart` di `/__daemon/healthz` SHALL valere per il momento in cui è letto: `true` solo col broker acceso sia per i turni nativi sia per quelli della CLI e con ogni turno aperto dentro il broker, compresi quelli che l'ultimo riavvio ci ha lasciato. Un turno che gira dentro il server o in un suo figlio (un endpoint, Codex, Muse, un agente ACP) finisce col riavvio: finché è aperto la risposta SHALL essere `false`. Ciò che non si riesce a sapere SHALL contare come perdita. Il giro del nodo SHALL trattare come riavvio con perdite anche quello verso una versione che cambia i sorgenti del turn host: il nodo lo compila prima di avviare il server, più a lungo di quanto il broker aspetti.

#### Scenario: un turno della CLI o nativo in corso
- **GIVEN** il broker acceso e una chat che sta rispondendo con Claude Code o con un modello nativo
- **WHEN** si legge `healthz`, prima e subito dopo un riavvio
- **THEN** `losslessRestart` SHALL essere `true`, e la risposta SHALL arrivare intera una volta sola

#### Scenario: un turno che il broker non tiene
- **GIVEN** la stessa chat e una seconda che risponde da un endpoint
- **WHEN** si legge `healthz`
- **THEN** `losslessRestart` SHALL essere `false`

#### Scenario: broker spento
- **GIVEN** un server avviato con `TOPICS_AI_BRIDGE=0`
- **WHEN** si legge `healthz`, anche senza turni
- **THEN** `losslessRestart` SHALL essere `false`

### Requirement: LOSSLESS-10 — Una card si giudica solo quando il suo motore c'è

Dopo un riavvio il dispatcher SHALL decidere se una card al lavoro ha ancora il suo turno vivo solo quando tutte le aree sono partite e i motori sono registrati, al più dopo 60 secondi. Un motore non ancora registrato SHALL non valere come «nessun turno vivo»: la card ripartirebbe da capo accanto al turno che il broker sta ancora portando avanti.

#### Scenario: il motore si registra tardi
- **GIVEN** una card a metà turno, il server riavviato, e il motore nativo che si registra dopo qualche secondo
- **WHEN** il dispatcher guarda le card del riavvio
- **THEN** la card SHALL essere ripresa in diretta e il modello SHALL ricevere la domanda una volta sola
