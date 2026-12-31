### Requirement: REFRESH-01 — Su uno schermo oltre i 60 Hz l'app disegna alla frequenza dello schermo
Il guscio macOS SHALL spegnere la preferenza di WebKit che tiene la pagina vicino
a 60 fotogrammi al secondo, per la finestra principale e per quelle staccate,
secondo l'impostazione «Fluidità»: 60 (è il default: chi non sceglie resta a 60,
anche con un file di impostazione assente o illeggibile), Automatica (il massimo
con l'alimentatore, 60 a batteria o in risparmio energia), Massima. Con «riduci
movimento» di sistema l'app SHALL restare a 60 qualunque sia la scelta.
L'impostazione SHALL NOT aggiungere cicli di disegno: alza solo il tetto a ciò che
si muove. Un passaggio alla
frequenza massima SHALL valere subito, senza ricaricare. Un ritorno a 60 SHALL
valere al più tardi dal caricamento successivo della pagina: WebKit tiene la
frequenza alta nella pagina in cui un'animazione ha già girato a quella
frequenza (misurato su macOS 27.3). Un WebKit senza
i selettori privati SHALL restare a 60 con una riga di log. L'impostazione sta
nella pagina Sistema delle Impostazioni, in Prestazioni, e SHALL NOT comparire dove non fa
niente: finestra su uno schermo che si ferma a 60 Hz, WebKit senza i selettori,
browser normale.

#### Scenario: nessuno ha scelto
- **GIVEN** nessuna impostazione salvata, su uno schermo a 120 Hz
- **WHEN** si apre l'app
- **THEN** l'app resta a 60

#### Scenario: riduci movimento
- **GIVEN** Fluidità su Massima
- **WHEN** si accende «riduci movimento» e la pagina si ricarica
- **THEN** l'app disegna a 60

#### Scenario: si collega l'alimentatore
- **GIVEN** Fluidità su Automatica e l'app a 60 su uno schermo a 120 Hz
- **WHEN** il Mac passa all'alimentatore
- **THEN** l'app disegna a 120 senza ricaricarsi

#### Scenario: si stacca l'alimentatore
- **GIVEN** Fluidità su Automatica e l'app a 120 fotogrammi al secondo
- **WHEN** il Mac passa a batteria e la pagina si ricarica
- **THEN** l'app disegna a 60

#### Scenario: WebKit senza i selettori privati
- **GIVEN** un WebKit che non risponde ai selettori delle feature
- **THEN** nessun selettore privato viene chiamato e l'app resta a 60

#### Scenario: schermo a 60 Hz o browser normale
- **GIVEN** la finestra su uno schermo a 60 Hz, oppure Topics aperto in un browser
- **WHEN** si apre Sistema, Prestazioni
- **THEN** la riga «Fluidità» non c'è

#### Scenario: app ferma
- **GIVEN** l'app aperta, senza turni in corso né pannelli che misurano
- **THEN** non c'è un ciclo di requestAnimationFrame né un'animazione in corso

#### Scenario: «Riduci movimento» e righe che escono
- **WHEN** nel sistema è attivo «Riduci movimento» e una chat si archivia
- **THEN** la riga sparisce senza animazione di uscita
