### Requirement: CHAT-NAME-01 — Un nome scritto dalla persona non si tocca mai

Ogni chat SHALL sapere chi le ha dato il nome: `name_source` vale `user` o
`auto`. Un nome dato con Rinomina, `/rename`, alla creazione o da un altro
agente SHALL essere `user`. SHALL essere `auto` solo il segnaposto «New Chat», le
prime parole del primo messaggio e i nomi dati dalla AI. Un nome `user` NON SHALL
essere cambiato da nessun automatismo, nemmeno se la persona lo scrive mentre la
AI sta rispondendo.

Le chat che esistevano prima SHALL risultare `user`, salvo quelle ancora
chiamate «New Chat»: nel dubbio il nome è della persona, e nessuna chat vecchia
SHALL essere rinominata in massa.

#### Scenario: la persona rinomina mentre la AI pensa un nome
- **GIVEN** una chat col nome automatico e una richiesta alla AI in corso
- **WHEN** la persona la rinomina e poi la AI risponde
- **THEN** resta il nome della persona, anche nei turni dopo

#### Scenario: le chat di prima
- **GIVEN** un database con una chat «Potresti sistemare la pagina dei» e una «New Chat»
- **WHEN** si applica la migration
- **THEN** la prima è `user` e la seconda `auto`, e nessuna cambia nome
