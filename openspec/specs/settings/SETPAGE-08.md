### Requirement: SETPAGE-08 — Ogni impostazione è a due clic dal menu utente

Il menu utente SHALL avere UNA riga «Impostazioni», con in coda la sua
scorciatoia (⌘,), che apre la pagina: sul telefono sull'indice, altrove dove
era rimasta, la prima volta su «Aspetto». ⌘, SHALL aprire la stessa pagina. Dal
menu aperto ogni voce della pagina SHALL essere raggiungibile in al massimo due
clic: la riga, poi la sua pagina nell'indice. Le altre tre righe del menu
(USERMENU-01) SHALL aprire ognuna la sua pagina in un clic, anche se la pagina è
già aperta altrove. La pagina NON SHALL chiudere nessuna scelta dietro una riga da
aprire. Il suono di
un tipo di avviso si sceglie sulla pagina stessa, in schede sempre in vista sotto i tipi
(NOTIF-ROUTE-04).

La ricerca della pagina SHALL trovare anche Amici, Organizzazioni e l'accesso
all'account, dire dove stanno e portarci.

#### Scenario: Ogni voce in due clic
- **GIVEN** il menu utente aperto
- **WHEN** premo la riga Impostazioni e la pagina di una voce nell'indice
- **THEN** la voce è sulla pagina, senza altri clic

#### Scenario: Una voce di un'altra sezione
- **GIVEN** la pagina Impostazioni
- **WHEN** cerco «amici» e premo Invio
- **THEN** la pagina è su «Profilo e piano», con gli Amici in evidenza
