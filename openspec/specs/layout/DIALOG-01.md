### Requirement: DIALOG-01 — Un dialogo ha un guscio solo

Ogni dialogo dell'app (domanda di conferma, Nuova chat, impostazioni di una chat,
Novità, scorciatoie, chiave di firma, condivisione di un progetto) SHALL essere disegnato dal componente
`Dialog`: velo, scheda, titolo, corpo che scorre, risposte in fondo, tasto di
chiusura. La larghezza SHALL venire da tre ruoli: 420 px una domanda o un modulo
breve, come il pannello dei menu; 560 px un modulo a sezioni; 880 px una lettura
a colonne. Nessun dialogo SHALL superare la finestra meno 32 px.

All'apertura il fuoco SHALL entrare nel dialogo e Tab SHALL passare da un
comando all'altro restandoci, anche dove il motore salta i pulsanti (WebKit su
macOS). Esc, il
tasto di chiusura e la pressione sul velo SHALL chiuderlo, e il fuoco SHALL
tornare a dove era. Con due dialoghi aperti SHALL rispondere solo quello in cima.
Un selettore aperto da un dialogo SHALL stare sopra il dialogo e prendersi il
primo Esc. Sotto i 768 px il dialogo SHALL essere un foglio dal bordo basso,
largo quanto lo schermo, che si chiude anche tirandolo giù.

Un dialogo con qualcosa di scritto e non salvato SHALL chiedere prima di
chiudersi, con la stessa domanda per ogni via: Esc, velo, tasto di chiusura,
Annulla e strappo del foglio, che torna al suo posto. Senza niente di scritto
SHALL chiudersi e basta. La domanda sta nel guscio (`unsaved`). Avvisi e
suggerimenti SHALL stare sopra il dialogo, su un piano della scala (`Z_NOTICE`).
Un gruppo di opzioni SHALL essere una sola fermata del Tab, con le frecce
dentro, e il fuoco d'apertura SHALL evitare il tasto di chiusura se c'è altro.

Tutti i testi SHALL venire dai cataloghi. Un controllo SHALL fallire se nasce un
dialogo fuori dal guscio, un pannello che galleggia con una larghezza sua o un
`<select>` nativo non dichiarato. Restano fuori dal guscio, dichiarati col
perché: i visori a schermo intero, la pagina di benvenuto e le palette. La
pagina di benvenuto SHALL tenere la stessa larghezza nei suoi due passi. La
ricerca nei file SHALL essere larga 560 px, dalla scala; il campo della nuova tab
aperto sopra la pagina (⌘K, ⌘P) SHALL essere largo 712 px, come nella sua tab.

#### Scenario: una scorciatoia apre e chiude un dialogo
- **GIVEN** il fuoco nel campo del messaggio
- **WHEN** apro Nuova chat dalla tastiera
- **THEN** il fuoco è nel nome della chat
- **WHEN** premo Esc
- **THEN** il dialogo è chiuso e il fuoco è di nuovo nel campo del messaggio

#### Scenario: un selettore dentro un dialogo
- **GIVEN** le impostazioni di una chat aperte
- **WHEN** apro il selettore del modello e premo Esc
- **THEN** si chiude il selettore e le impostazioni restano aperte

#### Scenario: sul telefono
- **WHEN** apro le scorciatoie su uno schermo largo 375 px
- **THEN** il dialogo tocca il bordo basso, è largo 375 px e una pressione sul velo lo chiude

#### Scenario: uno strappo con qualcosa di scritto
- **GIVEN** Nuova chat sul telefono, con un nome e un primo messaggio
- **WHEN** butto giù il foglio con uno strappo
- **THEN** il foglio torna su e chiede se chiudere senza salvare
- **WHEN** rispondo Annulla
- **THEN** nome e messaggio sono ancora lì

#### Scenario: un salvataggio che fallisce
- **GIVEN** le impostazioni di una chat aperte
- **WHEN** il server rifiuta il salvataggio
- **THEN** l'avviso è disegnato sopra il dialogo e si può chiudere, e il dialogo resta aperto

#### Scenario: un dialogo scritto a mano
- **GIVEN** un componente che scrive `aria-modal` o usa `MODAL_PANEL` da sé
- **THEN** `client/src/lib/dialogShell.test.ts` fallisce nominando il file
