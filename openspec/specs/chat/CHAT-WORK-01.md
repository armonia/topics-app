### Requirement: CHAT-WORK-01 — Il lavoro di una chat sta in un pannello a destra, o dietro una riga sola

Obiettivo, passi, agenti, comandi, attese, file cambiati e checkpoint SHALL stare in un posto
solo: un pannello a destra, accanto al testo se la CHAT è larga almeno 1.120 punti (`workLayout`,
`client/src/lib/chatWorkLayout.ts`), sopra la destra della chat se è più stretta (un pannello dei file
aperto, una chat divisa, un tablet): lì NON SHALL sfocare né bloccare niente, e lascia libero il campo. In una chat
non più larga del pannello (la finestra delle pagine espansa accanto) SHALL essere un foglio.
Esc lo chiude da ovunque, tranne da un campo in cui si scrive. Solo sul telefono è un foglio dal basso. Conta la larghezza della chat, mai quella dello schermo. Sotto l'ultimo messaggio resta solo ciò che blocca la chat: le
domande.

- Il pannello e il foglio SHALL aprirsi solo a mano. Un lavoro che parte o finisce NON SHALL
  spostare il testo. Il pannello NON SHALL stringere la colonna di lettura: se c'è margine sta
  accanto al testo, altrimenti la colonna si sposta intera.
- Aperto a mano su una chat stretta, il pannello SHALL restare aperto quando la chat si allarga; chiuso a mano, SHALL
  restare chiuso.
- Il pannello SHALL essere alto quanto ciò che contiene, fino allo spazio libero della sua colonna, e poi scorrere.
- CHI STA SOPRA CHI. Il pannello sta sopra ciò che nella chat è fermo (messaggi, tacche dei messaggi: quelle, mentre
  le copre, NON SHALL spuntare). Ciò che si apre dopo e per scelta (menu, suggerimenti, anteprime) sta sopra di lui.
  NON SHALL coprire né tagliare una domanda che aspetta la persona, il messaggio aperto intero in cima o la finestra
  delle pagine della chat: si ferma prima.
- LA DESTRA DELLA CHAT HA UN GIUDICE SOLO (`client/src/lib/chatColumn.ts`), che dà il posto insieme a pannello e
  finestra delle pagine: due che si guardavano a vicenda finivano uno sotto l'altra, e la domanda sotto tutti e due.
  Una domanda che aspetta NON SHALL mai stare sotto qualcosa che la persona non ha aperto da quando la domanda è lì.
  Pannello e finestra si dividono l'altezza sopra la domanda; se non basta per tutti e due, l'ultimo chiesto si vede e
  l'altro resta con la sola testata, che un clic riapre.
- Un clic sul lavoro SHALL far vedere sempre il pannello: se è ridotto alla testata lo riapre, non lo chiude; se sopra
  la domanda non c'è posto, è la persona che lo ha chiesto adesso, e può coprirla.
- Il pannello SHALL scorrere da solo. È l'unica scatola: le sezioni sono divise da un filo.
- Dei passi: i fatti in una riga che si apre, quello in corso intero, i prossimi cinque su due
  righe al massimo, gli altri dietro «altri N» che si apre lì.
- Di un agente: nome e tempo sulla prima riga, l'azione sotto. Un nome (agente o attesa) SHALL stare su
  una riga sola, tagliato se non ci sta e intero nel suggerimento; dove è stretto cede il posto la
  barra del tempo, non il nome. Nel foglio i primi tre e «altri N».
- Il lavoro che il motore ha lasciato in corso SHALL potersi fermare da qui: insieme, perché il motore
  non sa fermarne uno, e il pulsante lo dice («Ferma tutti»). Un comando ha il suo «Ferma» sulla riga.
  La regola «solo nome e tempo» del telefono (SUBSTRIP-01) vale per la riga nella colonna della
  chat, NON per il foglio: lì l'azione resta sotto il nome.
- La riga dei file SHALL dire «da unire» o «già uniti» solo quando è agli atti: l'esito dell'unione della
  card, o i file che git tiene ancora fuori da un commit («almeno 3 da unire» se sono una parte). Altrimenti
  non dice niente (`client/src/lib/changesMerged.ts`).
- Più attese sulla stessa cosa SHALL essere una riga, dalla più vecchia (`groupWaits`).
- Le azioni sull'obiettivo SHALL stare in un solo menu «⋯». Toglierlo chiede conferma.

#### Scenario: una domanda e la finestra delle pagine nella sua colonna
- **GIVEN** una chat stretta col pannello aperto
- **WHEN** in fondo c'è una domanda, o la finestra delle pagine sta in basso a destra
- **THEN** il pannello finisce sopra, e di tutti e tre si legge e si clicca ogni punto

#### Scenario: una domanda alta, la finestra delle pagine e il pannello, tutti e tre
- **GIVEN** una domanda con due foto, e la finestra delle pagine rimasta aperta in alto a destra
- **WHEN** si clicca il lavoro
- **THEN** la finestra è la riga delle sue pagine, il pannello è sotto di lei, e la domanda è intera
- **WHEN** si riapre la finestra dalla sua riga
- **THEN** la finestra si vede intera e il pannello resta con la testata; un clic sul lavoro li scambia di nuovo

#### Scenario: un piano vero
- **GIVEN** un obiettivo con 41 passi di 150 caratteri, 11 fatti, e 6 agenti
- **WHEN** si apre il pannello a 1440 o il foglio a 390
- **THEN** si leggono «11 fatti», il passo in corso intero, cinque passi e «altri 24 passi»
- **AND** ogni nome di agente sta su una riga e il testo della chat non si è mosso
