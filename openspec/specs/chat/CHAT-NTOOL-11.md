### Requirement: CHAT-NTOOL-11 — Una chat spegne ciò che ha acceso, e lo spegne chiudendosi

I processi che un comando `bash` di una chat lascia accesi SHALL essere
registrati nel database come della chat, ognuno con pid e segno di avvio. Si
riconoscono dal gruppo di processi della shell del comando e da un segno nel
loro ambiente, che segue anche chi esce dal gruppo. Un
pid riusato da un altro programma SHALL NOT essere considerato suo. La guardia
(CHAT-NTOOL-09) SHALL ammettere un processo registrato dalla chat, o da un suo
sotto-agente, e i discendenti di quel processo, anche in un comando successivo,
dopo un riavvio del server e con la cwd fuori dal workspace. Un'altra chat SHALL
ricevere il rifiuto, e il server di Topics con ciò che esegue SHALL NOT diventare
di nessuna chat per questa via. Il rifiuto SHALL dire come si spegne ciò che la
chat ha acceso.

Archiviando la chat (da sola, con tutto il suo progetto, o come tentativo
scartato di una card) i suoi processi registrati, coi discendenti, SHALL essere
spenti (TERM, poi KILL). Uno avviato con `TOPICS_KEEP=1` è un servizio voluto:
SHALL restare acceso, con ciò che ha sotto. Vale sui due server. Su Windows non
si registra nulla.

Archiviando la chat SHALL essere spento anche un server di prova che nessuno ha
registrato, come quello lasciato da una CLI con la propria shell (Claude Code):
il processo più alto il cui ambiente porta il nome della chat
(`TOPICS_SESSION_KEY`), o di un suo sotto-agente, il cui padre è morto, coi
discendenti. È di prova quando la sua cartella di lavoro, o un file di
configurazione o di codice nominato nel suo comando, sta in una cartella
temporanea o nel worktree della chat. Un'applicazione installata
(`Applications`, pacchetto `.app`) e un demone condiviso (`daemon` nel comando)
SHALL restare accesi ovunque siano. SHALL restare anche ciò che ha ancora il
padre, ciò che è dichiarato con `TOPICS_KEEP=1`, ciò che il pannello Processi
sta eseguendo e i ponti di Topics. Su macOS un programma di sistema non mostra
il proprio ambiente e non si riconosce per questa via.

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

#### Scenario: archiviare il progetto o scartare un tentativo
- **GIVEN** un processo lasciato da una chat
- **WHEN** si archivia in blocco il suo progetto, o il suo tentativo viene scartato
- **THEN** il processo viene spento come nell'archiviazione della singola chat

#### Scenario: un programma di cui non si legge l'ambiente
- **GIVEN** un comando che lascia in background un programma il cui ambiente non mostra il segno (su macOS `ssh`, `sleep`, `bash`)
- **WHEN** il comando finisce
- **THEN** è registrato perché sta nel gruppo di processi della shell; se il comando contiene `TOPICS_KEEP=1` è un servizio voluto

Limite: un programma di sistema di macOS che esce dal gruppo (`ssh -f`, un
demone) non si riconosce, e la guardia lo rifiuta.

#### Scenario: un server rimasto senza padre muore con la chat
- **GIVEN** un server di prova che porta il nome della chat, non registrato, il cui processo padre è morto
- **WHEN** la chat viene archiviata
- **THEN** il server termina
- **AND** restano accesi quello di un'altra chat, quello con `TOPICS_KEEP=1` e quello col padre vivo

#### Scenario: app e demoni restano
- **GIVEN** un'applicazione, un demone condiviso e un processo avviato fuori da cartelle temporanee e worktree, tutti col nome della chat e il padre morto
- **WHEN** la chat viene archiviata
- **THEN** restano tutti e tre accesi
