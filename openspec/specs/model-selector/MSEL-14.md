### Requirement: MSEL-14: Le scelte salvate seguono il modello successore

Quando una famiglia Claude ha una versione più nuova, oppure un modello Codex
dichiara `upgrade.model`, le scelte salvate (impostazioni, chat archiviate
comprese, card, board, profili agente, revisori, vista leggibile, modello
fisso dei lavori programmati non cancellati) uguali alla versione più recente
di prima SHALL passare alla nuova, nella stessa famiglia, tenendo `[1m]` e il
prefisso del runtime. Una scelta più vecchia per scelta SHALL NOT muoversi, e
chi riprende la versione vecchia dopo il passaggio SHALL restarci fino alla
versione successiva. Prima di spostare, una richiesta da 1 token SHALL provare
che il modello nuovo risponde su questo account: senza 200 non si sposta nulla
e si riprova al controllo dopo. Una chat con un turno in corso o legata a una
card in corso SHALL aspettare. Una chat archiviata SHALL muoversi senza
effetti visibili: resta archiviata, non cambia `updated_at` né posto nella
lista, nessun evento alle finestre, nessuna sessione avviata o ripresa. Una
card chiusa (fatta o archiviata) e la chat archiviata in cui gira solo lei
SHALL NOT muoversi finché la card resta chiusa. Una scelta su una versione V
che la famiglia ha lasciato, nata prima che la lasciasse e senza riga in
`model_follow_moves` con partenza da V, il passaggio non l'aveva vista (card
riaperta, chat archiviata saltata da una regola precedente): SHALL passare
alla versione più recente della famiglia, con le stesse attese (turno in
corso, card in corso, CLI, card e chat insieme, prova). Una scelta spostata da
V e rimessa a mano su V SHALL restarci; una versione che la famiglia non ha
mai lasciato SHALL NOT muoversi.
Solo il server primario scrive, in lotti brevi (una scelta e la sua riga in
`model_follow_moves` nella stessa transazione, una card con le sue chat mai
divisa), con il prima e dopo di ogni scelta spostata, che non viene potato; il
registro attività riceve solo una riga di riassunto coi conteggi.

#### Scenario: nuova versione di Opus
- **GIVEN** chat e card fissate su `claude-opus-5-5` e `claude-code:claude-opus-5-5[1m]`, una su `claude-opus-4-8`
- **WHEN** la lista ufficiale porta `claude-opus-5-6` e la richiesta di prova risponde 200
- **THEN** le prime passano a `claude-opus-5-6` e `claude-code:claude-opus-5-6[1m]`, quella su 4.8 resta

#### Scenario: scelta ripresa dopo il passaggio
- **GIVEN** il passaggio a `claude-opus-5-6` è già avvenuto
- **WHEN** qualcuno rimette `claude-opus-5-5` e il controllo riparte
- **THEN** la scelta resta `claude-opus-5-5`

#### Scenario: chat archiviata al passaggio
- **GIVEN** una chat archiviata su `claude-opus-5-5`, per esempio una chat di canale che risponde ancora
- **WHEN** la lista ufficiale porta `claude-opus-5-6`
- **THEN** passa a `claude-opus-5-6` con la sua riga, resta archiviata, `updated_at` resta com'era e nessuna finestra riceve un evento

#### Scenario: chat archiviata saltata da un passaggio precedente
- **GIVEN** il passaggio a `claude-opus-5-6` è avvenuto con una regola che saltava le archiviate, e una chat archiviata è rimasta su `claude-opus-5-5` senza riga
- **WHEN** parte il controllo periodico
- **THEN** passa a `claude-opus-5-6` restando archiviata; un'archiviata con una riga da 5.5 e rimessa a mano su 5.5 resta su 5.5

#### Scenario: card chiusa per due versioni
- **GIVEN** una card fatta e la sua chat archiviata su `claude-opus-5-5` durante i passaggi a `claude-opus-5-6` e poi a `claude-opus-5-7`, e un'altra spostata a 5.6 e chiusa prima del passaggio a 5.7
- **WHEN** le card vengono riaperte e parte il controllo periodico
- **THEN** card e chat passano insieme a `claude-opus-5-7`; una chat spostata da 5.5 e rimessa a mano su 5.5 resta su 5.5

#### Scenario: lavoro programmato con modello fisso
- **GIVEN** un lavoro programmato non cancellato con `model` uguale a `claude-sonnet-5-5`
- **WHEN** la lista ufficiale porta `claude-sonnet-5-6`
- **THEN** il suo `model` passa a `claude-sonnet-5-6` con la sua riga, `updated_at` resta com'era; un lavoro cancellato resta com'è
