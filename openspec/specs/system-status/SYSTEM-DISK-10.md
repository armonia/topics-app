### Requirement: SYSTEM-DISK-10 — Topics dice cosa occupa ogni disco di ogni macchina, e quanto resta non misurato

Ogni macchina SHALL misurare da sé le cartelle di un catalogo per usi, che una persona può
estendere o restringere nella cartella dati, e SHALL salvare ogni cartella appena letta. I dati
condivisi fra file (cloni APFS, collegamenti fisici) SHALL contare una volta sola; di ogni
cartella SHALL essere detto anche quanto si libera togliendola. Lo spazio usato che nessuna
cartella spiega SHALL essere una voce propria, «non misurato», mai fuso in un uso. Una cartella
non leggibile SHALL risultare non leggibile, mai zero. Su macOS i dati di altre app e le librerie
multimediali NON SHALL essere letti finché la persona non lo abilita. Ciò che è cresciuto in un giorno SHALL
essere elencato con il progetto, la card o la chat che ci lavora, quando si sa.

`GET /api/disk-space` SHALL rispondere dall'ultima misura salvata, senza aspettare una cartella
né un altro computer. Il server principale SHALL tenere l'ultima mappa ricevuta da ogni nodo.
La mappa e lo strumento `disk_usage` degli agenti NON SHALL rimuovere niente.

#### Scenario: cartelle annidate
- **GIVEN** due cartelle del catalogo una dentro l'altra
- **THEN** ogni byte SHALL essere contato nella più interna, e usi più non misurato SHALL fare lo spazio usato

#### Scenario: cartella di cloni
- **GIVEN** un file e cinque suoi cloni APFS
- **THEN** la cartella SHALL pesare quanto un file solo

#### Scenario: nodo spento
- **GIVEN** un nodo che ha già mandato la sua mappa e ora non risponde
- **THEN** la schermata SHALL mostrare l'ultima mappa e dire che il nodo non è raggiungibile
