### Requirement: SETPAGE-08 — Ogni impostazione è a due clic dal menu utente

Il menu utente SHALL avere UNA riga «Impostazioni», con in coda la sua
scorciatoia (⌘,), che apre la pagina: sul telefono sull'indice, altrove dove
era rimasta, la prima volta su «Aspetto». ⌘, SHALL aprire la stessa pagina. Dal
menu aperto ogni voce della pagina SHALL essere raggiungibile in al massimo due
clic: la riga, poi la sua pagina nell'indice. La pagina NON SHALL chiudere
nessuna scelta dietro una riga da aprire; Piano, Strumenti degli agenti, Sistema
e Spazio su disco sono righe che aprono la loro vista. Il suono di
un tipo di avviso si sceglie sulla pagina stessa, in schede sempre in vista sotto i tipi
(NOTIF-ROUTE-04).

La ricerca della pagina SHALL trovare anche ciò che vive altrove (Amici,
Organizzazioni), dire dove sta e portarci.

#### Scenario: Ogni voce in due clic
- **GIVEN** il menu utente aperto
- **WHEN** premo la riga Impostazioni e la pagina di una voce nell'indice
- **THEN** la voce è sulla pagina, senza altri clic

#### Scenario: Una voce che vive altrove
- **GIVEN** la pagina Impostazioni
- **WHEN** cerco «amici» e premo Invio
- **THEN** si apre il Profilo sugli amici
