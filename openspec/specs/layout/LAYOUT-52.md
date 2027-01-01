### Requirement: LAYOUT-52 — Dentro un progetto la vista espansa ha la stessa barra di quella normale, intera

Espandere una cella di un progetto SHALL dare la vista che si avrebbe se quella cella fosse sola: arriva ai bordi del
progetto, senza cornice, e la barra è una. Con le tab di lato il titolo SHALL essere «progetto › pane», nella riga del
titolo, e il riquadro NON SHALL averne una seconda; con le tab in alto la striscia della cella SHALL portare i comandi del
progetto (colonna, file, avvio) anche se la cella non era la prima. Se restano più celle (la chat con il suo browser)
ognuna tiene la sua barra e i comandi stanno nella prima.

Quale cella è la prima e se è sola SHALL deciderlo un posto solo, contando le celle che si VEDONO, mai quelle salvate
(`shownGids`, `client/src/components/Layout/GroupLayout.tsx`).

Sulla barra SHALL esserci il comando per tornare alla vista divisa: senza cornice è l'uscita che si vede. Ogni pezzo della
barra SHALL stare dentro la finestra, senza niente sopra, e si clicca davvero; i semafori del Mac restano liberi.

Nella barra il progetto SHALL avere una sola icona, la sua, intera; i bollini dei comandi SHALL stare dentro la barra, staccati
dal suo piede anche con la finestra delle pagine espansa sotto; il nome SHALL leggersi intero finché c'è spazio (LAYOUT-TITLE-01).
Sotto la barra la riga dei messaggi (CHAT-MYPROMPTS-01) SHALL vedersi e premersi come a riposo.

#### Scenario: la colonna chiusa sul Mac
- **GIVEN** un progetto con due o tre celle, la colonna chiusa e il guscio del Mac
- **WHEN** si espande una cella
- **THEN** il contenuto comincia sotto la barra come a riposo, senza fasce vuote, e nessun pezzo sta sotto i semafori

#### Scenario: una cella che non è la prima
- **GIVEN** le tab in alto e i comandi del progetto nella prima cella
- **WHEN** si espande la seconda
- **THEN** i comandi del progetto sono sulla sua barra
- **WHEN** si preme il comando che la rimpicciolisce
- **THEN** le celle tornano come prima, coi comandi nella prima
