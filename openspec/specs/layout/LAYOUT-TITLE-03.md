### Requirement: LAYOUT-TITLE-03 — Un doppio clic sul nome lo rinomina lì

Un doppio clic su una tab o sul titolo, e «Rinomina» nel suo foglio, SHALL
trasformare il nome in un campo al suo posto (`RenameField`, `MENU-03`), senza
finestre e senza moduli dentro il foglio. Vale per chat, terminali e browser. Un
doppio clic su un'anteprima SHALL anche fissarla (TAB-SYNC-03). Un progetto, un
file e una vista non hanno un nome da dare: lì il doppio clic non fa altro. Il
campo SHALL crescere col testo fino ai comandi a destra, senza spostare ciò che
gli sta accanto. Il campo del messaggio NON SHALL prendersi il fuoco mentre un nome si scrive.

#### Scenario: rinominare dal titolo
- **WHEN** faccio doppio clic sul titolo di una chat, scrivo un nome e premo Invio
- **THEN** il titolo e la riga della colonna portano il nome nuovo
- **WHEN** rifaccio doppio clic, scrivo e premo Esc
- **THEN** il nome resta quello di prima
