### Requirement: CHROME-UNDER-01 — Ciò che scorre passa sotto la barra, in ogni pane che può

Dai 768 px in su il contenuto che scorre SHALL passare dietro la barra in alto, non
fermarsi a una fascia piena sotto di lei. Vale per la chat, anche in un progetto, per le
pagine dell'app (consumi, profilo, processi, account, agenti, automazioni, sistema,
funzioni) e per la nuova tab. Il meccanismo SHALL essere uno: la pane riprende lo spazio
della barra (`.under-chrome`, `.chat-under-chrome`) e chi scorre lo restituisce in cima
(`.under-chrome-scroll`, l'intestazione della lista nella chat).

A riposo la prima riga SHALL stare sotto la barra. Un salto a un punto della pagina e
un'intestazione che resta in cima SHALL fermarsi al fondo della barra, e la barra di
scorrimento SHALL cominciare sotto le tab. La riga del proprio messaggio, nella chat,
NON SHALL coprire ciò che passa sopra di lei.

Resta sotto la barra, senza passarci dietro, solo:
- la pagina web, che nell'app desktop è disegnata sopra tutto il resto;
- il terminale, la cui prima riga resterebbe coperta;
- la pane che comincia con una riga di comandi ferma (file, elenco dei file, modifiche,
  board, log): ciò che scorre finisce sotto quella riga.

Il telefono tiene la sua regola (`MOBILE-CHROME-15`).

#### Scenario: una pagina dell'app che scorre
- **GIVEN** una pagina dell'app più alta della finestra
- **THEN** in cima niente è dietro la barra
- **WHEN** scorre
- **THEN** il suo testo passa dietro la barra

#### Scenario: una riga di comandi ferma
- **GIVEN** la board, un terminale, una pagina web o un file
- **THEN** niente di loro è dietro la barra
