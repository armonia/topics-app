### Requirement: SYSTEM-DISK-08 — Topics libera una voce di spazio solo se la persona l'ha scelta, si rigenera e non è in uso

Finché la persona non sceglie, Topics SHALL misurare e mostrare senza togliere niente. La
persona SHALL poter liberare una voce subito, o accenderla perché si liberi da sola una volta
al giorno; una scelta illeggibile SHALL valere come spenta.

Accendere una voce e liberarla subito SHALL essere gesti della sola persona. Una richiesta con la
credenziale di un agente, o senza credenziali, SHALL ricevere 403 `person_only` e non cambiare
niente. Con una chiave registrata SHALL servire la firma; senza chiave SHALL bastare
l'interfaccia, anche su macOS, salvo dove l'installazione pretende la firma. Spegnere, leggere e
misurare SHALL restare aperti: non tolgono niente.

SHALL uscire solo una voce che si rigenera, col comando di pulizia dello strumento e mai
cancellando la sua cartella a mano. Una voce solo mostrata NON SHALL potersi liberare né
accendere, anche quando il motivo compare dopo l'ultima misura.

L'uso SHALL essere letto subito prima di liberare: file aperti, cartelle di lavoro, programmi
avviati da lì e installazioni in corso di quello strumento. Se la lettura manca, la voce SHALL
restare. Nella cache di npx SHALL restare solo il pezzo in uso
o scritto nell'ultima ora. Un programma avviato con lo strumento da più di un'ora NON SHALL
contare come installazione in corso.

Ogni giro SHALL lasciare una riga con la voce, quanto ha liberato e perché il resto è rimasto.
Lo spazio liberato SHALL essere il peso prima meno quello dopo, e «non misurato» se una delle
due letture manca.

#### Scenario: prima installazione
- **GIVEN** nessuna scelta salvata
- **THEN** nessun comando di pulizia SHALL partire, per quanto a lungo il server giri

#### Scenario: un agente prova ad accendere o a liberare
- **GIVEN** una richiesta col token di un agente, anche vestita da interfaccia
- **THEN** la risposta SHALL essere 403, la voce SHALL restare spenta e nessun comando SHALL partire

#### Scenario: finta interfaccia
- **GIVEN** una chiave registrata e una richiesta col segno dell'interfaccia ma senza firma
- **THEN** la risposta SHALL essere 403

#### Scenario: un processo vive dentro la cache di npx
- **GIVEN** due pezzi, uno con un processo dentro
- **THEN** SHALL uscire solo l'altro, e la riga SHALL dire che uno è rimasto

#### Scenario: un programma avviato con npx gira da giorni
- **GIVEN** un `npm exec` partito tre giorni fa e nessuna installazione in corso
- **THEN** la cache di npm SHALL potersi liberare

#### Scenario: non si sa chi la usa
- **GIVEN** la lettura dei processi che fallisce
- **THEN** la voce SHALL restare, col motivo

#### Scenario: voce in uso
- **GIVEN** una voce accesa trovata in uso
- **THEN** SHALL essere riprovata dopo un'ora, non il giorno dopo
