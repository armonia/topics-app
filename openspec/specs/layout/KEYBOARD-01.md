### Requirement: KEYBOARD-01 — Il campo in uso sta intero sopra la tastiera a schermo

Su ogni dispositivo che disegna una tastiera a schermo, a qualunque larghezza, il campo
con il fuoco SHALL stare intero sopra la tastiera, col cursore in vista; se cresce troppo
SHALL scorrere dentro di sé. L'app, i dialoghi, i fogli dal basso, la palette e i menu
SHALL finire sul bordo della tastiera. Chiusa la tastiera, tutto SHALL tornare dov'era
senza spazio lasciato libero.

La misura SHALL essere una sola (`client/src/lib/onScreenKeyboard.ts`): pubblica
`--visible-top`, `--visible-bottom` e `--visible-h`, e nessun'altra superficie SHALL
leggere `visualViewport` per sapere se la tastiera è aperta.

#### Scenario: scrivo in una chat piena, sul telefono e sul tablet
- **GIVEN** una chat piena, a 390, 834 e 1194 px di larghezza
- **WHEN** tocco il campo e la tastiera si apre
- **THEN** il campo finisce sul bordo della tastiera, anche con otto righe
- **WHEN** la tastiera si chiude
- **THEN** il campo è dov'era prima

#### Scenario: la palette aperta con la tastiera
- **WHEN** apro la palette e la tastiera sale
- **THEN** il foglio finisce sopra la tastiera e il suo campo si vede
