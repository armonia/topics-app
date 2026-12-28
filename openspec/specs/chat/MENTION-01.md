### Requirement: MENTION-01 — `@` cita qualunque cosa di Topics con un menu solo

Nel campo di scrittura di una chat, `@` SHALL aprire un menu unico con chat di ogni
progetto, sessioni di terminale, card, progetti, file e cartelle del progetto, agenti e
canali. Si cerca per una parte del nome, anche di più parole: ogni parola è l'inizio di
una parola del nome, maiuscole e accenti non contano. Prima ciò che è dello stesso
progetto, poi il più recente. I file si trovano anche a lettere sparse. In un checkout git l'elenco porta prima i file
tracciati e mai le cartelle ignorate; se il tetto lo taglia, il menu lo dice. Un messaggio
cita al massimo 30 cose, con un avviso. Il menu SHALL offrire solo ciò che questa finestra ha già
o può chiedere. Un testo di più parole che non nomina niente SHALL chiudere il menu, e
Invio SHALL spedire.

#### Scenario: una chat per nome
- **WHEN** scrivo `@pulizia dello` e premo Invio
- **THEN** la chat «pulizia dello spazio» diventa un'etichetta nel campo, e niente parte
