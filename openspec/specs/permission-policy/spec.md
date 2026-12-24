## Purpose

Chi decide se uno strumento di un agente può partire: la catena che sceglie la
policy dei permessi di una chat, i divieti fissi che nessun consenso scavalca, e
cosa succede dove nessuno può rispondere. Il resto di «Approva per me» sta nella change
`approva-per-me` finché non viene archiviata.

## Requirements

### Requirement: PERMPOL-01 — La policy dei permessi segue una catena

La policy di una chat SHALL essere la prima valida fra: la sua (`topics.permission_policy`), quella del suo progetto, l'impostazione generale dell'app, e infine `review`. Un valore assente o sconosciuto SHALL contare come non scritto. Il livello di autonomia storico SHALL NOT cambiare per questo.

#### Scenario: chat senza scelta in un progetto che ha scelto
- **GIVEN** un progetto con policy `ask` e una chat senza policy sua
- **WHEN** si legge la policy della chat
- **THEN** vale `ask`

#### Scenario: la chat vince sul progetto
- **GIVEN** la stessa chat con policy `yolo`
- **WHEN** si legge la policy
- **THEN** vale `yolo`

#### Scenario: nessuno ha scelto
- **GIVEN** né chat, né progetto, né impostazione generale
- **WHEN** si legge la policy
- **THEN** vale `review`

### Requirement: PERMPOL-03 — Le regole fisse vengono prima del revisore e non si scavalcano

Il revisore SHALL applicare per prime le regole fisse senza modello: i rifiuti del motore nativo valgono per ogni strumento che esegue una riga di comando libera (`Bash`, `Monitor`, `run_command` di Topics), e SHALL restare un no qualunque cosa dicano il modello o le regole del progetto. Gli strumenti di sola lettura e quelli di Topics SHALL passare senza chiamare il modello, tranne `run_command`: apre una shell, e con la policy `review` SHALL essere giudicato come un `Bash`, una volta sola, sulla richiesta di permesso.

Il server SHALL applicare le stesse regole fisse anche all'avvio di un `run_command`, per ogni motore e ogni policy, sulla riga che parte davvero e nella cartella in cui parte. Lì SHALL NOT chiamare il modello, e un push con lease SHALL partire solo se il revisore l'ha già giudicato.

I divieti fissi SHALL valere prima di ogni consenso salvato, globale o di progetto, in chat e nelle card, qualunque sia la policy; in una chat libera SHALL restare quelli che il motore nativo applica a ogni livello. Con la policy `review` un consenso su uno di questi strumenti o su `Read` SHALL NOT saltare il revisore, perché nomina lo strumento e non il comando.

#### Scenario: consenso salvato su Bash
- **GIVEN** «consenti sempre» su `Bash`, globale o di progetto
- **WHEN** arriva un push che riscrive un ramo, o un cambio di ramo nel checkout da cui gira il server
- **THEN** l'agente riceve un no, e nessun modello è interpellato

#### Scenario: run_command da un motore che non chiede permessi
- **GIVEN** una chat o una card, con qualunque policy tranne `yolo`
- **WHEN** `run_command` chiede un push che riscrive un ramo, o un cambio di ramo nel checkout da cui gira il server, anche solo per via della sua `cwd`
- **THEN** la risposta è 403 con la ragione della regola fissa, e nessun processo parte

#### Scenario: comando rifiutato
- **GIVEN** un `pkill` con l'opzione dopo il pattern e un modello che direbbe ALLOW
- **WHEN** il revisore giudica la richiesta
- **THEN** risponde deny con la sua ragione e il modello non è interpellato

#### Scenario: sola lettura
- **GIVEN** una richiesta su `Read`
- **WHEN** il revisore la giudica
- **THEN** risponde allow senza chiamare il modello

#### Scenario: comando di pura lettura
- **GIVEN** una riga di shell fatta solo di comandi e opzioni dell'elenco chiuso (`server/lib/shell-read-only.ts`), con ogni percorso che sta davvero, collegamenti seguiti, nella cartella dell'agente o in `/tmp` e senza un nome da segreto
- **WHEN** il revisore giudica la richiesta
- **THEN** passa senza modello; un'opzione fuori elenco, un carattere jolly, una variabile, una redirezione verso file o un percorso altrove la mandano al modello

#### Scenario: la cartella della shell non è nota
- **GIVEN** una riga con un percorso relativo, o con un comando che legge la cartella corrente
- **WHEN** non comincia con `cd` verso la cartella dell'agente scritta per intero
- **THEN** decide il modello, perché la shell conserva la cartella fra un comando e l'altro; nessun altro `cd` è riconosciuto

#### Scenario: strumenti di lettura e segreti
- **GIVEN** una richiesta di `Read`, `Grep` o `Glob`
- **WHEN** nomina un segreto o un file di stato della home, o cerca in una cartella fuori da quella dell'agente
- **THEN** decide il modello; un file nominato, senza un nome da segreto, passa anche altrove

#### Scenario: push distruttivo
- **GIVEN** un push che forza, cancella o rispecchia rami remoti, per opzione o per refspec, comunque sia scritto nella riga
- **WHEN** lo giudica il revisore o il motore nativo, in TypeScript o in Rust
- **THEN** è un no fisso

#### Scenario: checkout del server
- **GIVEN** un comando che sposta il ramo del checkout da cui gira il server
- **WHEN** arriva sul canale dei permessi
- **THEN** è un no fisso e il modello non è interpellato

#### Scenario: push con lease sul proprio ramo
- **GIVEN** un solo push con `--force-with-lease` verso il ramo su cui sta la cartella dell'agente, che non è main, master né il ramo predefinito
- **WHEN** il revisore giudica la richiesta
- **THEN** decide il modello; con un'altra destinazione, un `+`, `--force` accanto o un secondo push resta un no fisso, e nel motore nativo, che non ha un revisore, è sempre un no

#### Scenario: richiesta lunga
- **GIVEN** una richiesta di una card fino a 16.000 caratteri
- **WHEN** il revisore la giudica
- **THEN** il modello la legge intera; oltre, l'agente riceve un no che dice di dividere il comando

### Requirement: PERMPOL-05 — Una richiesta segnalata dove nessuno può rispondere è un no con il motivo

Con la policy `review`, un allow del revisore SHALL rispondere allow senza pannello e un deny SHALL tornare all'agente come annullamento con la ragione. Una segnalata SHALL arrivare alla persona; su una card della board o su un turno aperto da un risveglio automatico SHALL diventare un annullamento che dice il motivo e come proseguire. Il verdetto di una richiesta aperta SHALL essere ricordato, così le gambe successive non richiamano il modello. Una chat con altra policy SHALL NOT incontrare il revisore.

#### Scenario: card che nessuno guarda
- **GIVEN** una card della board e una richiesta che il revisore segnala
- **WHEN** la richiesta arriva sul canale
- **THEN** l'agente riceve un annullamento con il motivo del revisore

#### Scenario: chat con una persona
- **GIVEN** la stessa richiesta in una chat normale
- **WHEN** il revisore la segnala
- **THEN** resta in attesa della persona

### Requirement: PERMPOL-08 - Un lavoro programmato che parte senza la persona segue gli stessi divieti e la stessa policy

Con `agentJobs` su `auto` (PERSON-SIG-13) un lavoro a comando che una richiesta senza firma accende, riscrive da acceso o fa girare da spento SHALL essere giudicato prima di partire, come un `run_command`: prima i divieti fissi di PERMPOL-03, sul comando con le sue variabili, su ciò che una shell riceve con `-c` o da stdin e nella cartella in cui parte; poi la policy. La policy SHALL essere la più stretta fra quella del progetto, quella della cartella indicata e, se la richiesta porta la credenziale di una chat, quella della chat.

Un divieto fisso o un deny del revisore SHALL rispondere 403 con la ragione e non scrivere niente. Con la policy `ask`, o se il revisore segnala o non risponde, il lavoro SHALL restare spento in attesa della persona, che viene avvisata; far girare un lavoro spento SHALL rispondere 403. Dall'interfaccia la stessa richiesta SHALL rispondere `person_only`, così l'app la firma. Ciò che la persona firma SHALL partire come prima.

A ogni avvio il server SHALL riapplicare i divieti fissi, e SHALL NOT avviare un comando diverso da quello giudicato né uno la cui policy è diventata più stretta: il giro chiude `failed_to_start` con il motivo, e nessun modello è interpellato. La chat di un lavoro ad agente acceso senza la persona SHALL nascere con una policy non più larga di quella con cui è stato giudicato. I lavori accesi dalla persona, o esistenti prima di questa regola, SHALL NOT cambiare.

#### Scenario: comando vietato
- **GIVEN** `agentJobs` su `auto` e un progetto con qualunque policy tranne `yolo`
- **WHEN** un agente crea, accende, riscrive o fa girare un lavoro con un push che riscrive un ramo, o con un cambio di ramo nel checkout da cui gira il server
- **THEN** la risposta è 403 con la ragione della regola fissa, nessun processo parte e nessun modello è interpellato

#### Scenario: progetto che chiede sempre
- **GIVEN** `agentJobs` su `auto` e un progetto con policy `ask`
- **WHEN** un agente crea un lavoro a comando acceso
- **THEN** il lavoro nasce spento, aspetta la persona e lei è avvisata; parte solo dopo la sua firma

#### Scenario: il revisore decide
- **GIVEN** `agentJobs` su `auto` e un progetto con policy `review`
- **WHEN** un agente crea un lavoro a comando
- **THEN** con allow parte all'ora prevista senza un secondo giudizio, con deny riceve 403, con flag o senza risposta il lavoro aspetta la persona

#### Scenario: il mondo cambia dopo l'accensione
- **GIVEN** un lavoro giudicato e acceso
- **WHEN** la sua cartella diventa il checkout da cui gira il server, o la policy del progetto passa ad `ask`
- **THEN** il giro successivo chiude `failed_to_start` con il motivo e nessun processo parte
