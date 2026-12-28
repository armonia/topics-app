### Requirement: REFRESH-01 — Su uno schermo oltre i 60 Hz l'app disegna alla frequenza dello schermo
Il guscio macOS SHALL spegnere la preferenza di WebKit che tiene la pagina vicino
a 60 fotogrammi al secondo, per la finestra principale e per quelle staccate,
secondo l'impostazione «Fluidità»: 60 (è il default, e vale anche con un file di
impostazione assente o rovinato), Automatica (il massimo con l'alimentatore, 60 a
batteria o in risparmio energia), Massima. Con «Riduci movimento» attivo nel
sistema il guscio SHALL chiedere 60 qualunque sia la scelta. A schermo fermo
l'app SHALL NOT tenere attivo alcun ciclo di disegno: la frequenza alta si paga
solo mentre qualcosa si muove. Un passaggio alla
frequenza massima SHALL valere subito, senza ricaricare. Un ritorno a 60 SHALL
valere al più tardi dal caricamento successivo della pagina: WebKit tiene la
frequenza alta nella pagina in cui un'animazione ha già girato a quella
frequenza (misurato su macOS 27.3). Un WebKit senza
i selettori privati SHALL restare a 60 con una riga di log. L'impostazione sta nel
menu utente, livello Prestazioni, sotto gli fps, e SHALL NOT comparire dove non fa
niente: finestra su uno schermo che si ferma a 60 Hz, WebKit senza i selettori,
browser normale.

#### Scenario: nessuno ha scelto
- **GIVEN** un'installazione senza l'impostazione salvata
- **THEN** l'app disegna a 60 come prima

#### Scenario: riduci movimento
- **GIVEN** Fluidità su Massima
- **WHEN** nel sistema si attiva «Riduci movimento»
- **THEN** il guscio torna a chiedere 60 e nessuna animazione di uscita parte

#### Scenario: app ferma
- **GIVEN** l'app aperta, senza turni in corso né pannelli che misurano
- **THEN** non c'è un ciclo di requestAnimationFrame né un'animazione in corso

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
- **WHEN** si apre il livello Prestazioni
- **THEN** la riga «Fluidità» non c'è
