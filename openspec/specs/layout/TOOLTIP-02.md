### Requirement: TOOLTIP-02 — Il suggerimento compare solo se dice qualcosa, e se ne va al primo gesto

Il suggerimento NON SHALL comparire quando le sue parole sono già tutte leggibili
nell'elemento; un testo tagliato, trasparente o riservato ai lettori di schermo non
conta come leggibile. SHALL aspettare circa 600 ms a puntatore fermo la prima volta e
comparire subito sull'elemento vicino, sempre accanto all'elemento che nomina (TOOLTIP-03). SHALL sparire a un clic, un tasto, uno
scorrimento che sposta l'elemento, un trascinamento o l'apertura del suo menu, e NON
SHALL tornare finché il puntatore non esce. Da tastiera SHALL comparire col focus
visibile, senza togliere l'attributo nativo. Mentre l'attributo è sospeso, un controllo
senza altro nome SHALL conservarlo per i lettori di schermo.

#### Scenario: le parole sono già scritte sul tasto
- **GIVEN** un tasto «Salva» col suggerimento «Salva»
- **WHEN** il puntatore ci si ferma
- **THEN** NON SHALL comparire niente

#### Scenario: qualcosa si apre sotto il puntatore fermo
- **GIVEN** un clic che apre un campo coi suoi tasti proprio lì sotto
- **WHEN** il puntatore non si muove
- **THEN** NON SHALL comparire il suggerimento di quei tasti finché non ci si va

#### Scenario: un gesto lo manda via
- **GIVEN** il suggerimento aperto su un'icona
- **WHEN** si preme un tasto e il puntatore si muove restando sull'icona
- **THEN** NON SHALL ricomparire, né il nostro né quello del sistema
