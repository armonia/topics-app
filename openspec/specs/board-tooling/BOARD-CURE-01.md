### Requirement: BOARD-CURE-01 - Una card di guasto nasce nel progetto che la può curare, una per guasto

Una card di primo livello aperta da un agente o da un'automazione SHALL nascere sulla board del progetto il cui repo è dichiarato in `cure_repo`. Per un guasto di CI o di runner, senza `cure_repo` la board SHALL essere quella del progetto che la segnalazione nomina (nome del progetto, o file di workflow che un solo progetto ha); se niente lo dice, la card resta dov'è stata aperta. Il job di CI orfano SHALL essere riconosciuto dal titolo (anche «vivo sul nodo ma chiuso su GitHub») quando non ha una chiave, o dalle sole chiavi del manutentore (`guasto-maint-ci-orfano-<runner>`, `fault-maint-ci-orfano-<runner>`); una card con un'altra chiave che parla di job orfani (il lavoro sulla cura) non è il guasto. Il guasto con quella chiave SHALL seguire la regola anche quando lo apre un `cron:*`; una card aperta con la chiave per runner SHALL contare come card di quel guasto. Lo stesso guasto segnalato da runner diversi SHALL essere una card sola: le segnalazioni successive diventano suoi commenti di servizio. Una card aperta di quel guasto che sta su un'altra board SHALL essere spostata senza chiedere quando una segnalazione dice dov'è la cura; se un agente la sta lavorando resta dov'è fino alla segnalazione successiva. Due repo diversi dichiarati SHALL restare due card. Un guasto di cui nessuno dice la cura e senza descrizione SHALL NOT essere unito ad altri: quando un aggiornamento automatico porta la descrizione, la card SHALL andare sulla board della cura o confluire nella card che già dice il guasto, lasciando la board. L'automazione SHALL poter continuare a usare l'id e la board ricevuti. Una card con più segnalatori SHALL chiudersi per mano automatica solo quando sono rientrati tutti; la persona la chiude quando vuole. Le card aperte da una persona non sono toccate.

#### Scenario: tre runner, un guasto
- **GIVEN** il manutentore (`cron:maintainer`, chiave per runner) che segnala «Job di CI vivo sul nodo ma chiuso su GitHub» su una board senza il codice, con il repo nella descrizione
- **WHEN** lo stesso guasto arriva da altri due runner
- **THEN** esiste una card sola, sulla board di topics-app, e i suoi commenti riportano le altre due segnalazioni

#### Scenario: stesse parole, due repo
- **WHEN** due segnalazioni uguali dichiarano due `cure_repo` diversi
- **THEN** esistono due card, ciascuna sulla board del suo repo

#### Scenario: la descrizione arriva dopo
- **GIVEN** il produttore che crea la card senza descrizione e la manda con un aggiornamento subito dopo
- **WHEN** segnalano due runner di un repo e uno di un altro
- **THEN** esistono due card, una per repo, ciascuna sulla sua board

#### Scenario: rientra un runner solo
- **GIVEN** una card che sta per tre runner
- **WHEN** l'automazione la chiude per uno di loro
- **THEN** resta aperta, e si chiude quando è arrivata la chiusura di tutti e tre
