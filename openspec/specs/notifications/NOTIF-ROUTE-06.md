### Requirement: NOTIF-ROUTE-06 — Volume, ripetizioni e ore di silenzio si scelgono dalla pagina

Sotto le schede dei suoni la pagina «Notifiche» SHALL avere il volume, uno per tutti i tipi, e
quante volte di fila suona il tipo scelto, da 1 a 5. Senza una scelta il volume SHALL essere
50% e la volta una sola: com'era prima che ci fossero. Muovere il volume NON SHALL far partire
un suono; «Ascolta» SHALL suonare quello del tipo scelto, col volume e le volte che si vedono.
Un trascinamento SHALL essere una scrittura sola.

Le ore di silenzio SHALL nascere spente. Accese, SHALL valere dalle 22 alle 8 per ogni tipo
tranne «Decidi tu», che ha il suo interruttore. La pagina SHALL dire a parole chi suona lo
stesso in quelle ore, o che non suona niente, e che il telefono segue le sue impostazioni. Le
ore SHALL seguire l'orologio del dispositivo: sul computer che tiene i dati quello che segna in
quel momento, altrove il fuso del dispositivo che ha scelto.

Una stessa scelta per più tipi SHALL essere una scrittura sola (`PUT
/api/notifications/preferences` con `types` e `patch`), tutta o niente, con le regole di
NOTIF-ROUTE-02 su chi può scrivere: una firma al massimo.

#### Scenario: chi non tocca niente
- **GIVEN** una persona senza scelte scritte
- **WHEN** apre la pagina
- **THEN** il volume SHALL essere 50%, la volta una, le ore di silenzio spente

#### Scenario: una notte tranquilla
- **WHEN** accendo le ore di silenzio
- **THEN** la pagina SHALL dire che dalle 22:00 alle 8:00 suona lo stesso «Decidi tu»
- **AND** spegnendo quell'interruttore SHALL dire che non suona niente
