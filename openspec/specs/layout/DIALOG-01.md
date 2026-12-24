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

Tutti i testi SHALL venire dai cataloghi. Un controllo SHALL fallire se nasce un
dialogo fuori dal guscio, un pannello che galleggia con una larghezza sua o un
`<select>` nativo non dichiarato. Restano fuori dal guscio, dichiarati col
perché: i visori a schermo intero, la pagina di benvenuto e le palette. La
pagina di benvenuto SHALL tenere la stessa larghezza nei suoi due passi, e anche
le palette SHALL prenderla dalla scala: 880 px ⌘K, 560 px la ricerca nei file,
240 px l'elenco di ⌘N, come il menu «+» che mostra le stesse voci.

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

#### Scenario: un dialogo scritto a mano
- **GIVEN** un componente che scrive `aria-modal` o usa `MODAL_PANEL` da sé
- **THEN** `client/src/lib/dialogShell.test.ts` fallisce nominando il file
