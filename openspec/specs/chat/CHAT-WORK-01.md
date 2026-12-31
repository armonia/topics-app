### Requirement: CHAT-WORK-01 — Il lavoro di una chat sta in un pannello a destra, o dietro una riga sola

Obiettivo, passi, agenti, comandi, attese, file cambiati e checkpoint SHALL stare in un posto
solo: un pannello a destra se la CHAT è larga almeno 1.120 punti (`workLayout`,
`client/src/lib/chatWorkLayout.ts`), altrimenti un foglio dal basso. Conta la larghezza della
chat, mai quella dello schermo. Sotto l'ultimo messaggio resta solo ciò che blocca la chat: le
domande.

- Il pannello e il foglio SHALL aprirsi solo a mano. Un lavoro che parte o finisce NON SHALL
  spostare il testo. Il pannello NON SHALL stringere la colonna di lettura: se c'è margine sta
  accanto al testo, altrimenti la colonna si sposta intera.
- Il pannello SHALL scorrere da solo. È l'unica scatola: le sezioni sono divise da un filo.
- Dei passi: i fatti in una riga che si apre, quello in corso intero, i prossimi cinque su due
  righe al massimo, gli altri dietro «altri N» che si apre lì.
- Di un agente: nome intero e tempo sulla prima riga, l'azione sotto, ed è quella che si taglia.
  Nel foglio i primi tre e «altri N».
  La regola «solo nome e tempo» del telefono (SUBSTRIP-01) vale per la riga nella colonna della
  chat, NON per il foglio: lì l'azione resta sotto il nome.
- Più attese sulla stessa cosa SHALL essere una riga, dalla più vecchia (`groupWaits`).
- Le azioni sull'obiettivo SHALL stare in un solo menu «⋯». Toglierlo chiede conferma.

#### Scenario: un piano vero
- **GIVEN** un obiettivo con 41 passi di 150 caratteri, 11 fatti, e 6 agenti
- **WHEN** si apre il pannello a 1440 o il foglio a 390
- **THEN** si leggono «11 fatti», il passo in corso intero, cinque passi e «altri 24 passi»
- **AND** nessun nome di agente è tagliato e il testo della chat non si è mosso
