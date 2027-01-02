### Requirement: PERMPOL-08 - Un lavoro programmato che parte senza la persona segue gli stessi divieti e la stessa policy

Con `agentJobs` su `auto` (PERSON-SIG-16) un lavoro a comando che una richiesta senza firma accende, riscrive da acceso, sposta a un altro orario, toglie dalla prova (`shadow: false`) o fa girare da spento SHALL essere giudicato prima di partire, come un `run_command`: prima i divieti fissi di PERMPOL-03, sul comando con le sue variabili, su ciò che una shell riceve con `-c` o da stdin e nella cartella in cui parte; poi la policy. La policy SHALL essere la più stretta fra quella del progetto, quella della cartella indicata e, se la richiesta porta la credenziale di una chat, quella della chat. Una cartella SHALL valere per il posto in cui porta davvero, collegamenti e `..` seguiti, anche quando è il progetto a essere scritto con un collegamento.

Un divieto fisso o un deny del revisore SHALL rispondere 403 con la ragione e non scrivere niente. Con la policy `ask`, o se il revisore segnala o non risponde, il lavoro SHALL restare spento in attesa della persona, che viene avvisata; far girare un lavoro spento SHALL rispondere 403. Con una chiave registrata, dall'interfaccia la richiesta senza firma SHALL rispondere `person_only`, così l'app la firma; senza chiave il clic è della persona (PERSON-SIG-16) e non viene giudicato. Ciò che la persona firma SHALL partire senza passare dalla policy; i divieti fissi (PERMPOL-03) valgono a ogni avvio anche per i suoi lavori.

A ogni avvio il server SHALL riapplicare i divieti fissi, e SHALL NOT avviare un comando diverso da quello giudicato né uno la cui policy è diventata più stretta: il giro chiude `failed_to_start` con il motivo, e nessun modello è interpellato. La chat di un lavoro ad agente acceso senza la persona SHALL nascere con una policy non più larga di quella con cui è stato giudicato; un lavoro che tiene la sua chat (`chatMode: keep`) SHALL aprirne una nuova quando la vecchia è più larga del giudizio.

Un giro SHALL conservare l'azione con cui è partito, e i suoi nuovi tentativi SHALL mandare quella. Una riscrittura senza firma dell'azione, del progetto o della consegna SHALL chiudere i giri aperti (`cancelled`), con `ask` e con `auto`.

Un lavoro dei canali arriva come lanciatore (`jarvis-channels cron-run <id>`, dalla cartella `/`): SHALL essere giudicato ciò che lancia, cioè `run` e `deliver` della definizione in `jobs.json`, letta dalla cartella dei canali di questo computer. Un comando segue le regole qui sopra; il prompt di un agente va al revisore sotto `review`; un esito diretto a un'altra persona che non sia il proprietario SHALL aspettare la persona, e lo stesso una definizione che non si legge. Il lanciatore di un altro eseguibile o di un'altra cartella SHALL essere giudicato come il comando che è. Se la definizione cambia, il server SHALL rigiudicare il lavoro (acceso o in attesa, mai uno spento dalla persona) e fino al nuovo giudizio SHALL NOT avviarlo. Una risposta che lascia il lavoro in attesa per il giudizio SHALL portare il motivo (`heldReason`), e i canali lo scrivono a chi l'ha creato.

Un lavoro o una card accesi dalla persona, o esistenti prima di questa regola, SHALL continuare a partire senza essere giudicati dalla policy finché nessuno li tocca senza firma. Una modifica senza firma, anche del solo orario, SHALL seguire PERSON-SIG-16: con `ask`, e per una card sempre, li spegne in attesa della persona.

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

#### Scenario: prompt riscritto fra due tentativi
- **GIVEN** un lavoro ad agente firmato il cui primo invio è fallito e aspetta il prossimo tentativo
- **WHEN** un agente ne riscrive il prompt senza firma
- **THEN** il giro chiude `cancelled` e il nuovo prompt non parte in quel giro; se lo riscrive la persona, il tentativo manda il prompt con cui il giro è partito

#### Scenario: fine della prova
- **GIVEN** un lavoro in prova (`shadow`) firmato, con un comando vietato
- **WHEN** un agente manda `shadow: false` senza firma
- **THEN** la risposta è 403 e il lavoro resta in prova

#### Scenario: chat tenuta più larga
- **GIVEN** un lavoro ad agente che tiene la sua chat, con policy `auto-apply`
- **WHEN** lo riscrive una chat con policy `ask`
- **THEN** il giro successivo parte in una chat nuova con policy `ask`

#### Scenario: lavoro dei canali
- **GIVEN** `agentJobs` su `auto` e un lavoro dei canali
- **WHEN** la definizione è innocua e l'esito va al proprietario, oppure contiene un comando vietato, oppure l'esito va a un'altra persona, oppure viene riscritta dopo
- **THEN** rispettivamente nasce acceso con la prossima ora, riceve 403, aspetta la persona con il motivo, viene rigiudicato
