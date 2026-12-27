### Requirement: SYSTEM-DISK-11 — Topics dice cosa occupa ogni disco di ogni macchina, e quanto resta non misurato

Ogni macchina SHALL misurare da sé le cartelle di un catalogo per usi, che una persona può
estendere o restringere nella cartella dati, e SHALL salvare ogni cartella appena letta. I dati
condivisi fra file (cloni APFS, collegamenti fisici) SHALL contare una volta sola; di ogni
cartella SHALL essere detto anche quanto si libera togliendola. Lo spazio usato che nessuna
cartella spiega SHALL essere una voce propria, «non misurato», mai fuso in un uso. Una cartella
non leggibile SHALL risultare non leggibile, mai zero. Su macOS i dati di altre app e le librerie
multimediali NON SHALL essere letti finché la persona non lo abilita. Ciò che è cresciuto in un giorno SHALL
essere elencato con il progetto, la card o la chat che ci lavora, quando si sa.

Il giro SHALL girare a priorità minima, a pezzi brevi, e NON SHALL partire da solo più di una
volta al giorno né mentre il computer è carico; fra un pezzo e l'altro SHALL aspettare se il
computer si scalda e SHALL potersi fermare. Un disco che non risponde NON SHALL fermare il server.
Su macOS i volumi di uno stesso contenitore APFS SHALL essere un disco solo, e `/System/Volumes`
NON SHALL essere percorso. Di una cartella con più voci di quelle tenute SHALL essere detto quante
ne restano e quanto pesano. Dove il sistema dice cosa è cambiato (macOS, Windows), un
giro successivo SHALL rileggere solo le cartelle cambiate, e SHALL rileggere tutto dopo un riavvio,
quando il sistema dice di aver perso degli avvisi e almeno una volta alla settimana.

`GET /api/disk-space` SHALL rispondere dall'ultima misura salvata, senza aspettare una cartella
né un altro computer. Il giro SHALL girare in un processo suo, che finisce con il giro; il server
SHALL tenere solo gli alberi da mostrare, e la memoria del giro NON SHALL crescere con il numero
delle cartelle oltre 20 byte a cartella. Il server principale SHALL tenere l'ultima mappa ricevuta da ogni nodo.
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
- **THEN** il giro SHALL fermarsi fra due pezzi finché si raffredda

#### Scenario: milioni di cartelle
- **GIVEN** un disco di 2,4 milioni di cartelle
- **THEN** il processo del giro SHALL restare sotto 300 MB, e il server SHALL crescere al massimo di 30 MB durante il giro
