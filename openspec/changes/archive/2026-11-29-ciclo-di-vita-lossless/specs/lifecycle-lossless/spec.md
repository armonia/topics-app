## ADDED Requirements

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

Il giro di `node-pool` SHALL rendere il riavvio del server del nodo senza perdite (broker attivo e processi staccati che sopravvivono a `systemctl restart`) prima di fidarsene, SHALL portare al nodo il commit del Mac anche quando non è su origin, e con un nodo senza perdite SHALL riallinearsi subito a posti pieni, anche con turni in volo.

#### Scenario: nodo indietro con un turno in volo
- **GIVEN** il nodo di oggi, senza l'ambiente del broker, con turni in volo e il commit del Mac solo sul Mac
- **WHEN** il giro gira
- **THEN** il nodo SHALL arrivare al commit del Mac appena i turni di quel momento finiscono, e ogni riallineamento dopo SHALL avvenire subito senza abbassare i posti

#### Scenario: il nodo ha una coda sua
- **GIVEN** il nodo che aspetta il riavvio a posti 0, con card già consegnate che aspettano nella sua coda (29/11: tre, e una è partita appena finito l'ultimo turno)
- **WHEN** l'ultimo turno in volo finisce
- **THEN** nessuna card della coda del nodo SHALL partire prima del riavvio (le sue board sono in pausa sul nodo per la durata dell'attesa, e una card in coda non conta come turno in volo), il riavvio SHALL arrivare al giro dopo, e dopo il riavvio la coda SHALL ripartire da sola, anche se il nodo rifiuta la prima ripresa

#### Scenario: il riavvio non taglia la card appena partita
- **GIVEN** il nodo in attesa del riavvio, una pausa della sua coda che fallisce e una card che parte dalla coda in quel momento (il Mac la legge ancora `queued` fino al poll)
- **WHEN** la pausa riesce al giro dopo, oppure la coda del nodo non si legge
- **THEN** il riavvio SHALL non cadere nel giro della pausa e SHALL aspettare 30 s dalla pausa riuscita; con la coda illeggibile una card che il Mac legge `queued` SHALL contare come turno; in entrambi i casi la card SHALL finire prima del riavvio

#### Scenario: una pausa che nessuno toglie
- **GIVEN** la coda del nodo in pausa per l'attesa
- **WHEN** l'attesa finisce in un modo che non è il riavvio riuscito: il riavvio fallisce, il riallineamento fallisce, il pool muore subito dopo una pausa, il server del nodo non risponde ancora dopo il riavvio, oppure riparte da solo durante l'attesa; oppure lo stato del Mac perde l'attesa (l'hook riscrive lo stato, il posto viene staccato, cambia il principale, il nodo diventa principale)
- **THEN** ogni board messa in pausa dall'attesa SHALL ripartire senza che nessuno intervenga: al giro stesso, o al primo giro in cui il server del nodo risponde (28/11: la coda spenta dal freno dei consumi è rimasta ferma tre ore e nessuno l'ha vista)

### Requirement: LOSSLESS-04 — Il freno delle accensioni cede alla prova di vita

Il freno delle accensioni SHALL considerarsi chiuso quando la macchina ha un battito proprio più recente dell'ultimo fallimento e più giovane di 90 s; un veto della preparazione del nodo con battito fresco SHALL non contare come fallimento d'accensione; la preparazione SHALL provare il tunnel prima di lanciare la sveglia.

#### Scenario: falso «spento»
- **GIVEN** due fallimenti d'accensione che hanno aperto il freno
- **WHEN** il PC manda un battito
- **THEN** il PC SHALL tornare a ricevere card al giro dopo

### Requirement: LOSSLESS-05 — Una migrazione di un file vivo non perde righe

Una migrazione che riscrive un file vivo SHALL rifiutarsi, senza scrivere niente, se una riga non vuota del file di prima non compare in nessuna destinazione dichiarata (il file nuovo, il file in cui sposta, la base), salvo uno scarto nominato. Lo scarto «è già nella base» SHALL valere solo per un testo uguale, non per un titolo uguale.

#### Scenario: sezione che sparirebbe
- **GIVEN** un SOUL con una sezione non tenuta e un preambolo con testo
- **WHEN** la migrazione calcola il piano
- **THEN** ogni riga SHALL finire in SOUL, RULES o base, oppure la migrazione SHALL fermarsi elencandola

### Requirement: LOSSLESS-06 — Il land in una cartella viva non perde e non chiede stash

Prima di toccare una cartella viva con lavoro non committato il land SHALL fotografarlo in un ref proprio, senza usare lo stash condiviso; i file in stage o modificati che il merge non tocca SHALL non fermare il land; una sovrapposizione fondibile SHALL passare; un conflitto o un non tracciato in collisione SHALL fermare il land con un codice proprio, mai `conflict`.

#### Scenario: file in stage nella casa di un agente
- **GIVEN** una casa con 5 file in stage che il ramo non tocca
- **WHEN** la card atterra
- **THEN** il merge SHALL essere su main, i 5 file SHALL restare in stage col loro contenuto e lo stash SHALL restare com'era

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
