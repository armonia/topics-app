### Requirement: MENU-04 — Ogni pannello ancorato e ogni scelta vengono dal kit

L'autonomia di una chat, i rami e la cronologia di git, lo sguardo alla sessione
di una card e le liste guidate da un campo SHALL essere disegnati da `Menu`: una
posizione, un'uscita e una larghezza presa dalla scala. Una lista guidata da un
campo SHALL essere larga quanto il campo, SHALL lasciargli il fuoco e sul
telefono SHALL restare accanto al campo, mai un foglio che lo copre. Lo sguardo
alla sessione NON SHALL prendere il fuoco né chiudere altri pannelli.

Una scelta fra voci SHALL usare `Select`: nessun `<select>` nativo. Rinominare
dal foglio della tab SHALL usare `RenameField`: Invio e l'uscita dal campo
salvano, Esc rimette il nome di prima.

I testi visibili SHALL venire dai cataloghi. Quelli non ancora tradotti SHALL
essere elencati uno per uno in `scripts/ui-text-remaining.json`, e un controllo
SHALL fallire quando ne nasce uno fuori dall'elenco.

#### Scenario: quanto può fare da sola una chat
- **WHEN** premo il livello di autonomia nel composer
- **THEN** il pannello si apre sopra, largo 320 px, col fuoco sul livello in uso
- **WHEN** premo Esc
- **THEN** è chiuso

#### Scenario: la lista dei comandi sul telefono
- **WHEN** scrivo «/» nel campo del messaggio su uno schermo largo 375 px
- **THEN** la lista sta sopra il campo, larga quanto il composer, e il fuoco resta nel campo

#### Scenario: una scelta dentro un pannello
- **GIVEN** il pannello di condivisione di una card
- **WHEN** scelgo un livello di accesso
- **THEN** il livello è salvato e il pannello resta aperto

#### Scenario: una finestra vuota
- **GIVEN** nessuna chat aperta e l'app in italiano
- **THEN** leggo «Benvenuto in Topics» e, in una finestra di progetto vuota, «Nessuna chat aperta» e «Nuova chat»

#### Scenario: un testo scritto a mano
- **GIVEN** un componente che scrive `<p>Nothing here</p>`
- **THEN** `scripts/ui-text-remaining.test.ts` fallisce nominando file e testo
