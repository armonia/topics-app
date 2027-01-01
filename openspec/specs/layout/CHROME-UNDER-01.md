### Requirement: CHROME-UNDER-01 — Ciò che scorre passa sotto la barra, in ogni pane che può

A ogni larghezza il contenuto che scorre SHALL passare dietro la barra in alto, non
fermarsi a una fascia piena sotto di lei. Vale per la chat, le pagine dell'app, la nuova
tab, la board, i file, le differenze, le modifiche, i log, i file del computer e il
terminale (`CHROME-UNDER-05`), da soli e dentro un progetto. Il meccanismo SHALL essere
uno: la pane riprende lo spazio della barra (`.under-chrome`, `.chat-under-chrome`) e chi
scorre lo restituisce in cima (`.under-chrome-scroll`, l'intestazione della lista nella chat).

A riposo la prima riga SHALL stare sotto la barra. Un salto a un punto della pagina e
un'intestazione che resta in cima SHALL fermarsi al fondo della barra, e la barra di
scorrimento SHALL cominciare sotto le tab. La riga del proprio messaggio, nella chat,
NON SHALL coprire ciò che passa sopra di lei.

In un file il cursore, una parola trovata e i numeri di riga NON SHALL fermarsi dietro la barra.

Resta sotto la barra, senza passarci dietro, solo la pagina web, che nell'app desktop è
disegnata sopra tutto il resto.

Un avviso in cima a una pane (un indirizzo che non risponde, una pagina ricaricata, la barra
di ricerca) SHALL cominciare al fondo della barra, anche sopra una nuova tab, che invece ci
passa dietro: nome, indirizzo e «Riprova» si leggono e si premono. Lo spazio SHALL essere
contato una volta sola: sotto l'avviso il resto della pane non lo ripete, e la pagina web
comincia sotto l'avviso (`.under-chrome-strips`).

Sul telefono la barra è la riga del titolo più l'orologio sopra di lei (`MOBILE-CHROME-15`).

#### Scenario: una pagina dell'app che scorre
- **GIVEN** una pagina dell'app più alta della finestra
- **THEN** in cima niente è dietro la barra
- **WHEN** scorre
- **THEN** il suo testo passa dietro la barra

#### Scenario: una pagina web
- **GIVEN** una pagina web
- **THEN** niente di lei è dietro la barra

#### Scenario: il cursore di un file
- **GIVEN** un file scorso fino a metà
- **WHEN** il cursore risale riga per riga, o la ricerca salta a una parola
- **THEN** la riga si ferma sotto la barra

#### Scenario: un indirizzo che non risponde
- **GIVEN** una tab aperta su una porta dove nessuno risponde
- **THEN** la fascia che lo dice è tutta sotto la barra, e «Riprova» si preme
- **WHEN** la cella si espande
- **THEN** la fascia è ancora tutta sotto la barra
