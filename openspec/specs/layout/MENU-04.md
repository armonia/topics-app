### Requirement: MENU-04 — Ogni pannello ancorato e ogni scelta vengono dal kit

I rami e la cronologia di git, lo sguardo alla sessione di una card e le liste
guidate da un campo SHALL essere disegnati da `Menu`: una posizione, un'uscita e
una larghezza presa dalla scala. Una lista guidata da un
campo SHALL essere larga quanto il campo, SHALL lasciargli il fuoco e sul
telefono SHALL restare accanto al campo, mai un foglio che lo copre. La lista è
disegnata fuori dal riquadro del campo, quindi il campo SHALL dire a un lettore
di schermo qual è la sua lista (`aria-controls`) e quale voce è evidenziata
(`aria-activedescendant`), solo mentre la lista è aperta. Lo sguardo
alla sessione NON SHALL prendere il fuoco né chiudere altri pannelli.

Una scelta fra voci SHALL usare `Select`, e un campo libero che propone nomi già
usati SHALL usare `SuggestField`: nessuna tendina del browser (`<select>`,
`<datalist>`). I soli controlli disegnati dal sistema SHALL essere quelli di ora,
data con ora e colore, elencati con il loro motivo in
`client/src/lib/nativeControls.test.ts`. Invio in un campo con proposte SHALL
tenere quello che è scritto finché le frecce non hanno scelto un nome; il primo
Esc SHALL chiudere solo la lista. Rinominare
dal foglio della tab SHALL usare `RenameField`: Invio e l'uscita dal campo
salvano, Esc rimette il nome di prima.

I testi visibili SHALL venire dai cataloghi. Quelli non ancora tradotti SHALL
essere elencati uno per uno in `scripts/check/ui-text-remaining.json`, e un controllo
SHALL fallire quando ne nasce uno fuori dall'elenco.

#### Scenario: i rami di un progetto
- **WHEN** premo il nome del ramo nel pannello git
- **THEN** si apre il menu con «Locali» e quanti sono, nella lingua dell'app, dentro la finestra
- **WHEN** premo Esc
- **THEN** è chiuso

#### Scenario: il gruppo di un obiettivo nuovo
- **GIVEN** un progetto che ha già dei gruppi
- **WHEN** premo il campo «Primo gruppo»
- **THEN** la lista dei gruppi è quella dell'app, larga quanto il campo, e il fuoco resta nel campo
- **WHEN** premo freccia giù e Invio
- **THEN** il campo porta il nome scelto e l'obiettivo non è ancora creato
- **WHEN** riapro la lista e premo Esc
- **THEN** la lista è chiusa e il pannello è ancora aperto

#### Scenario: la lista dei comandi sul telefono
- **WHEN** scrivo «/» nel campo del messaggio su uno schermo largo 375 px
- **THEN** la lista sta sopra il campo, larga quanto il composer, e il fuoco resta nel campo

#### Scenario: la lista di `/model` letta dal campo
- **WHEN** scrivo `/model op` nel campo del messaggio
- **THEN** il campo indica la lista dei modelli e la voce evidenziata, e la freccia giù indica la seguente
- **WHEN** svuoto il campo
- **THEN** il campo non indica più nessuna lista

#### Scenario: una scelta dentro un pannello
- **GIVEN** il pannello di condivisione di una card
- **WHEN** scelgo un livello di accesso
- **THEN** il livello è salvato e il pannello resta aperto

#### Scenario: una finestra vuota
- **GIVEN** nessuna chat aperta e l'app in italiano
- **THEN** leggo «Ti diamo il benvenuto in Topics» e, in una finestra di progetto vuota, «Nessuna chat aperta» e «Nuova chat»

#### Scenario: un testo scritto a mano
- **GIVEN** un componente che scrive `<p>Nothing here</p>`
- **THEN** `scripts/check/ui-text-remaining.test.ts` fallisce nominando file e testo
