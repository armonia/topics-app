### Requirement: PERMPOL-13 - Un lavoro dei canali è giudicato per ciò che farà, non per il lanciatore

Un lavoro creato dal servizio dei canali (`jarvis-channels`) parte da un lanciatore uguale per tutti. Il giudizio di PERMPOL-08 SHALL leggere il lavoro che il lanciatore farà: il comando, con la home scritta per esteso, le sue variabili e ciò che riceve da stdin, oppure il testo che un agente porterà avanti; e la cartella in cui avviene, quella che il comando nomina o quella dell'agente, mai la radice del disco per mancanza d'altro. I divieti fissi SHALL valere sul comando che il lanciatore avvia, alla creazione e a ogni avvio, chiunque abbia acceso il lavoro. Un testo per un agente SHALL NOT essere letto come una riga di shell.

Il lavoro SHALL essere giudicato con la policy più severa fra quella della cartella in cui avviene e quella generale dell'installazione, alla creazione e a ogni avvio: una cartella senza revisore SHALL NOT bastare a farlo partire senza un giudizio. La chat di un testo per un agente la aprono i canali, in quella cartella, e nessuno può stringerla: se lì la policy è più larga di quella del giudizio, il lavoro SHALL aspettare la persona, e SHALL NOT partire se la cartella lo diventa dopo.

Ciò che è giudicato e ciò che parte SHALL essere lo stesso testo: il lanciatore SHALL ricevere la definizione insieme all'ordine di partire, e l'avvio SHALL essere rifiutato se non è quella giudicata. SHALL aspettare la persona, senza che un modello sia interpellato, un lanciatore che non dice che cosa farà, che porta altre variabili o un'altra configurazione, l'id di un altro lavoro, un campo che Topics non conosce o un altro lanciatore dentro, e una definizione data a un programma che non è quello dei canali.

Con qualunque policy, un esito che va a qualcuno che non è la proprietaria SHALL far aspettare il lavoro (PERSON-SIG-16). È della proprietaria la destinazione scritta in Topics (`scheduledDelivery.owner`), tutta intera, e la chat privata di chi il servizio dei canali conosce come suo proprietario: su Discord `user:<id>`, mai un numero da solo. Con un `thread` la chat accanto non prova niente, perché su Discord si scrive lì e la chat non viene letta: il lavoro SHALL aspettare la persona, tranne quando canale, chat e `thread` sono quelli scritti in Topics.

Quando nel servizio il lavoro cambia dopo il giudizio (il testo, il comando, chi riceve l'esito), il server SHALL rigiudicarlo da sé, una volta per ogni testo. Un nome nuovo non è un altro lavoro, e l'ora è giudicata dove cambia (PERMPOL-08): da soli SHALL NOT far rigiudicare il lavoro né togliere un'approvazione. Se passa, il lavoro resta acceso o si riaccende con la prossima ora; se non passa SHALL spegnersi e aspettare la persona, e SHALL NOT girare né il testo nuovo né quello di prima. Lo stesso SHALL valere, una volta, per i lavori dei canali che aspettavano la persona da prima di questa regola, tranne quelli scaduti, quelli che la persona ha spento e quelli che il servizio dei canali esegue già da sé, che partirebbero due volte. Con `agentJobs` su `ask` il server SHALL NOT accendere niente: un lavoro in attesa SHALL solo prendere il testo nuovo, così la persona accende ciò che girerà. Se il revisore tace il server SHALL NOT scrivere niente, e SHALL riprovare dopo qualche minuto. Un lavoro che la persona ha acceso prima di questa regola SHALL continuare come prima.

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

#### Scenario: il testo cambia dopo il giudizio
- **GIVEN** un lavoro dei canali giudicato e acceso
- **WHEN** `cron edit` ne cambia il testo in uno dubbio, e poi in uno innocuo
- **THEN** prima il lavoro si spegne e aspetta, poi torna acceso da solo con la prossima ora

#### Scenario: un nome nuovo
- **GIVEN** un lavoro dei canali approvato dalla persona, con `agentJobs` su `ask`
- **WHEN** `cron edit` ne cambia solo il nome, e poi il testo
- **THEN** dopo il nome il lavoro resta acceso, dopo il testo si spegne e aspetta la persona

#### Scenario: un esito per un'altra persona
- **WHEN** il lavoro manda il suo esito a una chat che non è della proprietaria, anche con la policy `auto-apply`
- **THEN** il lavoro nasce spento, e il motivo nomina quella chat

#### Scenario: la cartella dell'agente non prevede il revisore
- **GIVEN** la policy generale `review` e la cartella dell'agente in `yolo`
- **WHEN** dai canali nasce un testo per l'agente, e poi un comando
- **THEN** il testo aspetta la persona, e il comando parte solo se il revisore lo lascia passare

#### Scenario: un thread accanto alla chat della proprietaria
- **WHEN** il lavoro nomina la chat privata della proprietaria su Discord e un `thread`, di un altro canale o `user:` di un'altra persona
- **THEN** il lavoro nasce spento, e il motivo nomina quel `thread`

#### Scenario: un lavoro che aspettava da prima
- **GIVEN** un lavoro dei canali fermo in attesa della persona, con l'ora ancora da venire
- **WHEN** il server parte con questa regola
- **THEN** il suo testo è giudicato una volta: se passa il lavoro si accende da solo, altrimenti resta fermo e dice perché

**Limiti noti.**
- I lavori accesi prima di questa regola non hanno un giudizio registrato e partono ancora da `cron-run`, che rilegge la definizione a ogni giro: chi ne cambia il testo non passa dal revisore. Il 2 gennaio 2027, sull'installazione su cui è stata misurata, erano 101.
- Un testo che rimanda a un file, o un comando che avvia uno script, è giudicato dal percorso e non dal contenuto: chi cambia il file dopo cambia il lavoro.
- Il programma dei canali è quello nella cartella del servizio, o il primo `jarvis-channels` fra le cartelle dei programmi: uno con lo stesso nome messo in `~/.local/bin` può passare per quello vero.
- Un lavoro legato a una macchina (`--host`) è letto dopo la creazione, e non lo è quando i canali girano su più macchine.

> Tests: `native/server-app/src/wire/metering/schedule/channel_tests.rs`, `native/server-metering/src/schedule/channel_job.rs`, `native/server-metering/src/schedule/tests.rs`, `services/channels/tests/topics_cron.rs`
