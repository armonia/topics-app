### Requirement: LAYOUT-TITLE-03 — Un doppio clic sul nome lo rinomina lì

Un doppio clic su una tab o sul titolo, e «Rinomina» nel suo foglio, SHALL
trasformare il nome in un campo al suo posto (`RenameField`, `MENU-03`), senza
finestre e senza moduli dentro il foglio. Vale per chat, terminali e browser. Nella
colonna SHALL valere sul nome di una chat; il clic singolo SHALL aprirla subito,
senza aspettare un secondo clic. Un
doppio clic su un'anteprima SHALL anche fissarla (TAB-SYNC-03). Un progetto, un
file e una vista non hanno un nome da dare: lì il doppio clic non fa altro. Il
campo SHALL crescere col testo fino ai comandi a destra, senza spostare ciò che
gli sta accanto. Il campo del messaggio NON SHALL prendersi il fuoco mentre un nome si scrive.

Un campo che sparisce mentre è aperto (cambio chat, la chat che si chiude o si
archivia) SHALL salvare ciò che è scritto e chiudere la rinomina, e cambiare chat
da tastiera SHALL chiuderla anche nella colonna. Un nome vuoto o non toccato NON
SHALL salvarsi, neanche se intanto la AI ha cambiato quello della chat.

#### Scenario: rinominare dal titolo
- **WHEN** faccio doppio clic sul titolo di una chat, scrivo un nome e premo Invio
- **THEN** il titolo e la riga della colonna portano il nome nuovo
- **WHEN** rifaccio doppio clic, scrivo e premo Esc
- **THEN** il nome resta quello di prima

#### Scenario: rinominare dalla colonna
- **WHEN** faccio doppio clic sul nome di una chat nella colonna, scrivo un nome e premo Invio
- **THEN** la riga e la tab portano il nome nuovo, e con Esc resta quello di prima

#### Scenario: cambio chat a metà nome
- **GIVEN** la rinomina aperta e un nome scritto a metà
- **WHEN** premo ⌃Tab
- **THEN** la chat di prima prende quel nome, e tornando il campo è chiuso e il fuoco è nel messaggio
