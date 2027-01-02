### Requirement: SYSTEM-DISK-11 — Topics dice cosa occupa ogni disco di ogni macchina, e quanto resta non misurato

Ogni macchina SHALL misurare da sé le cartelle di un catalogo per usi, che una persona può
estendere o restringere nella cartella dati, e SHALL mostrare ogni cartella appena letta e salvarla entro mezzo minuto, o alla fine del giro. I dati
condivisi fra file (cloni APFS, collegamenti fisici) SHALL contare una volta sola; di ogni
cartella SHALL essere detto anche quanto si libera togliendola. Lo spazio usato che nessuna
cartella spiega SHALL essere una voce propria, «non misurato», mai fuso in un uso. Una cartella
non leggibile SHALL risultare non leggibile, mai zero. Su macOS i dati di altre app e le librerie
multimediali NON SHALL essere letti finché la persona non lo abilita. Ciò che è cresciuto in un giorno SHALL
essere elencato con il progetto, la card o la chat che ci lavora, quando si sa.

Il giro SHALL girare in un processo a parte che finisce con il giro. Né il processo né il server
NON SHALL tenere in memoria il riassunto di ogni cartella: ciò che serve al giro dopo SHALL stare
su disco. La memoria NON SHALL crescere con il numero delle cartelle. Un processo del giro che
non risponde da dieci minuti SHALL essere chiuso; l'attesa fra due pezzi NON SHALL contare.

Il giro SHALL girare a priorità minima, a pezzi brevi (su Windows a priorità bassa solo sul disco: sotto la
priorità normale del processore un computer pieno non lo fa mai avanzare), e NON SHALL partire da solo più di una
volta al giorno né mentre il computer è carico; se il computer si scalda SHALL rallentare, con una
pausa di 30 secondi fra due pezzi, senza fermarsi, e SHALL potersi fermare a richiesta. Un giro tagliato da un
riavvio del server SHALL riprendere da solo da dove era arrivato, senza aspettare il giorno dopo né che il
computer si raffreddi; ciò che era stato letto da più di un giorno SHALL essere riletto. Un disco che non risponde NON SHALL fermare il server.
Su macOS i volumi di uno stesso contenitore APFS SHALL essere un disco solo, e `/System/Volumes`
NON SHALL essere percorso. Di una cartella con più voci di quelle tenute SHALL essere detto quante
ne restano e quanto pesano. Dove il sistema dice cosa è cambiato (macOS, Windows), un
giro successivo SHALL rileggere solo le cartelle cambiate, e SHALL rileggere tutto dopo un riavvio (salvo riprendere un giro tagliato),
quando il sistema dice di aver perso degli avvisi e almeno una volta alla settimana.

Mentre un giro è in corso la mappa SHALL dire quante cartelle del catalogo ha letto su quante, e
la schermata SHALL mostrarlo; a giro finito o fermato quel conto SHALL sparire.

`GET /api/disk-space/machines` (le mappe) e `GET /api/disk-space` (le voci da liberare) SHALL
rispondere dall'ultima misura salvata, senza aspettare una cartella né un altro computer. La mappa
SHALL avere rotte sue: la risposta di `GET /api/disk-space` SHALL restare quella che dà anche il
server Rust. Il server principale SHALL tenere l'ultima mappa ricevuta da ogni nodo.
La mappa e lo strumento `disk_usage` degli agenti NON SHALL rimuovere niente.

#### Scenario: cartelle annidate
- **GIVEN** due cartelle del catalogo una dentro l'altra
- **THEN** ogni byte SHALL essere contato nella più interna, e usi più non misurato SHALL fare lo spazio usato

#### Scenario: cartella di cloni
- **GIVEN** un file e cinque suoi cloni APFS
- **THEN** la cartella SHALL pesare quanto un file solo

#### Scenario: un file che cresce
- **GIVEN** un giro già fatto su cartelle osservate
- **WHEN** un file cresce in una di esse
- **THEN** il giro dopo SHALL darne il nuovo peso rileggendo solo le cartelle toccate

#### Scenario: milioni di cartelle
- **GIVEN** un disco con molte più cartelle di un altro della stessa larghezza
- **THEN** il picco di memoria del giro NON SHALL crescere di più di 10 byte a cartella

#### Scenario: giro interrotto
- **GIVEN** un giro fermato dopo aver preso gli avvisi di cambiamento
- **THEN** il giro dopo SHALL rileggere comunque le cartelle che quegli avvisi nominavano

#### Scenario: nodo spento
- **GIVEN** un nodo che ha già mandato la sua mappa e ora non risponde
- **THEN** la schermata SHALL mostrare l'ultima mappa e dire che il nodo non è raggiungibile

#### Scenario: Mac con volume di Recovery
- **GIVEN** `/` e `/Volumes/Recovery` nello stesso contenitore APFS
- **THEN** SHALL essere mostrato un disco solo

#### Scenario: uso che nessuno ha potuto leggere
- **GIVEN** tutte le cartelle di un uso chiuse dal sistema
- **THEN** l'uso SHALL risultare non leggibile, non 0

#### Scenario: computer carico
- **GIVEN** un giro in corso e il computer che si scalda
- **THEN** il giro SHALL fare una pausa di 30 secondi fra due pezzi
- **AND** SHALL arrivare in fondo anche se il computer resta carico

#### Scenario: a che punto è il giro
- **GIVEN** un giro in corso su un computer carico
- **THEN** la mappa SHALL dire le cartelle lette e il totale
- **AND** fermato il giro, il conto SHALL sparire

#### Scenario: Windows a processore pieno
- **GIVEN** un computer Windows con tutti i processori occupati
- **THEN** il giro SHALL tenere la priorità normale del processore e chiedere letture dal disco a priorità bassa

#### Scenario: server riavviato a metà giro
- **GIVEN** un giro in corso quando il server si riavvia
- **THEN** il giro SHALL riprendere da solo, anche a computer carico, senza rileggere le cartelle già lette
- **AND** ogni cartella già letta SHALL tenere l'ora di quella lettura
- **AND** la misura completa SHALL avere l'ora della più vecchia di quelle letture
