### Requirement: MSEL-14: Le scelte salvate seguono il modello successore

Quando una famiglia Claude ha una versione più nuova, oppure un modello Codex
dichiara `upgrade.model`, le scelte salvate (impostazioni, chat, card, board,
profili agente, revisori, vista leggibile) uguali alla versione più recente di
prima SHALL passare alla nuova, nella stessa famiglia, tenendo `[1m]` e il
prefisso del runtime. Una scelta più vecchia per scelta SHALL NOT muoversi, e
chi riprende la versione vecchia dopo il passaggio SHALL restarci fino alla
versione successiva. Prima di spostare, una richiesta da 1 token SHALL provare
che il modello nuovo risponde su questo account: senza 200 non si sposta nulla
e si riprova al controllo dopo. Una chat con un turno in corso o legata a una
card in corso SHALL aspettare; una chat archiviata o una card chiusa SHALL NOT
muoversi finché resta tale. Riaperta, anche dopo più versioni, se è su una
versione V che la famiglia ha lasciato, è nata prima che la lasciasse e non ha
una riga in `model_follow_moves` con partenza da V, il passaggio non l'aveva
vista: SHALL passare alla versione più recente della famiglia, con le stesse
attese (turno in corso, card in corso, CLI, card e chat insieme, prova). Una
scelta spostata da V e rimessa a mano su V SHALL restarci; una versione che la
famiglia non ha mai lasciato SHALL NOT muoversi.
Solo il server primario scrive, in una transazione, con il prima e
dopo di ogni scelta spostata in `model_follow_moves`, che non viene potata; il
registro attività riceve solo il riassunto coi conteggi.

#### Scenario: nuova versione di Opus
- **GIVEN** chat e card fissate su `claude-opus-5-5` e `claude-code:claude-opus-5-5[1m]`, una su `claude-opus-4-8`
- **WHEN** la lista ufficiale porta `claude-opus-5-6` e la richiesta di prova risponde 200
- **THEN** le prime passano a `claude-opus-5-6` e `claude-code:claude-opus-5-6[1m]`, quella su 4.8 resta

#### Scenario: scelta ripresa dopo il passaggio
- **GIVEN** il passaggio a `claude-opus-5-6` è già avvenuto
- **WHEN** qualcuno rimette `claude-opus-5-5` e il controllo riparte
- **THEN** la scelta resta `claude-opus-5-5`

#### Scenario: chat archiviata al passaggio e riaperta dopo
- **GIVEN** una chat archiviata su `claude-opus-5-5` al passaggio a `claude-opus-5-6`, senza riga in `model_follow_moves`
- **WHEN** viene riaperta e parte il controllo periodico
- **THEN** passa a `claude-opus-5-6` e riceve la sua riga; una chat spostata e rimessa a mano su 5.5, o nata dopo il passaggio su 5.5, resta dov'è

#### Scenario: chat archiviata per due versioni
- **GIVEN** una chat archiviata su `claude-opus-5-5` durante i passaggi a `claude-opus-5-6` e poi a `claude-opus-5-7`, e un'altra spostata a 5.6 e archiviata prima del passaggio a 5.7
- **WHEN** vengono riaperte e parte il controllo periodico
- **THEN** passano entrambe a `claude-opus-5-7`; una chat spostata da 5.5 e rimessa a mano su 5.5 resta su 5.5
