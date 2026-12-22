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
muoversi. Solo il server primario scrive, in una transazione, con il prima e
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
