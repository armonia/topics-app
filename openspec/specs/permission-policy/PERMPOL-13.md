### Requirement: PERMPOL-13 - Un lavoro dei canali è giudicato per ciò che farà, non per il lanciatore

Un lavoro creato dal servizio dei canali (`jarvis-channels`) parte da un lanciatore uguale per tutti. Il giudizio di PERMPOL-08 SHALL leggere il lavoro che il lanciatore farà: il comando, con la home scritta per esteso, le sue variabili e ciò che riceve da stdin, oppure il testo che un agente porterà avanti; e la cartella in cui avviene, quella che il comando nomina o quella dell'agente, mai la radice del disco per mancanza d'altro. I divieti fissi SHALL valere sul comando che il lanciatore avvia, alla creazione e a ogni avvio, chiunque abbia acceso il lavoro. Un testo per un agente SHALL NOT essere letto come una riga di shell.

Ciò che è giudicato e ciò che parte SHALL essere lo stesso testo: il lanciatore SHALL ricevere la definizione insieme all'ordine di partire, e l'avvio SHALL essere rifiutato se non è quella giudicata. SHALL aspettare la persona, senza che un modello sia interpellato, un lanciatore che non dice che cosa farà, che porta altre variabili o un'altra configurazione, l'id di un altro lavoro, un campo che Topics non conosce o un altro lanciatore dentro, e una definizione data a un programma che non è quello dei canali.

Con qualunque policy, un esito che va a qualcuno che non è la proprietaria SHALL far aspettare il lavoro (PERSON-SIG-16). È della proprietaria la destinazione scritta in Topics (`scheduledDelivery.owner`) e ogni chat che il servizio dei canali conosce come sua.

Un giro che il servizio dei canali rimanda (quota finita, il giro di prima ancora aperto) SHALL chiudere `skipped` con il motivo: non è riuscito e non è un guasto.

#### Scenario: un lavoro innocuo
- **GIVEN** `agentJobs` su `auto` e la policy `review`
- **WHEN** dai canali un agente programma un testo che legge delle note e risponde alla proprietaria
- **THEN** il revisore legge quel testo e la cartella dell'agente, e il lavoro nasce acceso con la prossima ora scritta

#### Scenario: un comando pericoloso nello stesso lanciatore
- **WHEN** il lavoro porta dentro un push che riscrive un ramo, da solo o in `sh -c`
- **THEN** la risposta è 403 con la ragione della regola fissa, nessuna riga è scritta e nessun modello è interpellato

#### Scenario: il revisore ha un dubbio
- **WHEN** il testo dice di mettere online un sito
- **THEN** il lavoro nasce spento e aspetta la persona, con il motivo (PERMPOL-14)

#### Scenario: un esito per un'altra persona
- **WHEN** il lavoro manda il suo esito a una chat che non è della proprietaria, anche con la policy `auto-apply`
- **THEN** il lavoro nasce spento, e il motivo nomina quella chat

**Limiti noti.** Il giudizio legge il lavoro e non ciò che gli altri programmi faranno: un testo che rimanda a un file, o un comando che avvia uno script, mostrano al revisore il percorso e non il contenuto. Un lavoro legato a una macchina (`--host`) è letto dopo la creazione, e non lo è quando i canali girano su più macchine.

> Tests: `native/server-app/src/wire/metering/schedule/channel_tests.rs`, `native/server-metering/src/schedule/channel_job.rs`, `native/server-metering/src/schedule/tests.rs`, `services/channels/tests/topics_cron.rs`
