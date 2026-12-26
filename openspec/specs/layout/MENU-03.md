### Requirement: MENU-03 — Si rinomina dove il nome è scritto

Rinomina, dal menu di una chat o di un gruppo, SHALL chiudere il menu e
trasformare il nome in un campo nella sua riga (o tessera), col fuoco e il testo
selezionato, senza spostare niente intorno. Invio e l'uscita dal campo SHALL
salvare, Esc SHALL rimettere il nome di prima; un nome vuoto NON SHALL essere
salvato. Dopo Invio o Esc il fuoco SHALL tornare alla riga. Esc nel campo NON
SHALL fermare il turno della chat. Il campo SHALL essere uno solo (`RenameField`).

#### Scenario: rinominare una chat
- **WHEN** scelgo Rinomina dal menu di una chat, scrivo un nome e premo Invio
- **THEN** la riga porta il nome nuovo, senza che si sia aperto nessun modulo
- **WHEN** scelgo di nuovo Rinomina, scrivo e premo Esc
- **THEN** la riga porta il nome che aveva

#### Scenario: rinominare un gruppo e una tessera
- **WHEN** scelgo Rinomina dal menu di un gruppo o di una chat fissata
- **THEN** il campo sta al posto del nome nella sua intestazione o tessera, e Invio, uscita dal campo ed Esc fanno lo stesso che nella riga
