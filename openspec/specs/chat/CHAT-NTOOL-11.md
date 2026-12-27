### Requirement: CHAT-NTOOL-11 — Una chat spegne ciò che ha acceso, e lo spegne chiudendosi

I processi che un comando `bash` di una chat lascia accesi SHALL essere
registrati nel database come della chat, ognuno con pid e segno di avvio. Un
pid riusato da un altro programma SHALL NOT essere considerato suo. La guardia
(CHAT-NTOOL-09) SHALL ammettere un processo registrato dalla chat, o da un suo
sotto-agente, e i discendenti di quel processo, anche in un comando successivo,
dopo un riavvio del server e con la cwd fuori dal workspace. Un'altra chat SHALL
ricevere il rifiuto, e il server di Topics con ciò che esegue SHALL NOT diventare
di nessuna chat per questa via. Il rifiuto SHALL dire come si spegne ciò che la
chat ha acceso.

Archiviando la chat i suoi processi registrati, coi discendenti, SHALL essere
spenti (TERM, poi KILL). Uno avviato con `TOPICS_KEEP=1` è un servizio voluto:
SHALL restare acceso, con ciò che ha sotto. Vale sui due server. Su Windows non
si registra nulla.

#### Scenario: un comando successivo spegne il processo di prima
- **GIVEN** un comando della chat che lascia un processo con cwd fuori dal workspace
- **WHEN** un comando successivo della stessa chat, anche dopo un riavvio del server, esegue `kill` col suo pid
- **THEN** riesce e il processo termina

#### Scenario: un'altra chat non lo spegne
- **GIVEN** lo stesso processo
- **WHEN** il `bash` di un'altra chat esegue `kill` col suo pid
- **THEN** fallisce con `topics signal guard: refused` e il processo è vivo

#### Scenario: un pid riusato non è della chat
- **GIVEN** una riga registrata il cui segno di avvio non è quello del processo vivo con quel pid
- **WHEN** la chat prova a spegnerlo o viene archiviata
- **THEN** il processo resta vivo

#### Scenario: archiviare la chat spegne i suoi processi
- **GIVEN** un processo lasciato dalla chat e uno avviato con `TOPICS_KEEP=1`
- **WHEN** la chat viene archiviata
- **THEN** il primo termina e il secondo resta acceso
