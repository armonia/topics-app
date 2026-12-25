### Requirement: BOARD-CURE-01 - Una card di guasto nasce nel progetto che la può curare, una per guasto

Una card di primo livello aperta da un agente o da un'automazione SHALL nascere sulla board del progetto il cui repo è dichiarato in `cure_repo`. Per un guasto di CI o di runner, senza `cure_repo` la board SHALL essere quella del progetto che la segnalazione nomina (nome del progetto, o file di workflow che un solo progetto ha); se niente lo dice, la card resta dov'è stata aperta. Lo stesso guasto segnalato da runner diversi SHALL essere una card sola: le segnalazioni successive diventano suoi commenti di servizio. Una card aperta di quel guasto che sta su un'altra board SHALL essere spostata senza chiedere quando una segnalazione dice dov'è la cura; se un agente la sta lavorando resta dov'è fino alla segnalazione successiva. Due repo diversi dichiarati SHALL restare due card. Le card aperte da una persona non sono toccate.

#### Scenario: tre runner, un guasto
- **GIVEN** un job di CI orfano segnalato da un agente su una board senza il codice
- **WHEN** lo stesso guasto arriva da altri due runner, con il file di workflow e con `cure_repo`
- **THEN** esiste una card sola, sulla board di topics-app, e i suoi commenti riportano le altre due segnalazioni

#### Scenario: stesse parole, due repo
- **WHEN** due segnalazioni uguali dichiarano due `cure_repo` diversi
- **THEN** esistono due card, ciascuna sulla board del suo repo
