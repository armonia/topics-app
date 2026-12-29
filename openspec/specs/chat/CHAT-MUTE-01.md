### Requirement: CHAT-MUTE-01 — Un turno che non è mai partito non resta «al lavoro»

Un turno nativo la cui richiesta non è arrivata al processo che lo esegue SHALL
ripartire da solo o chiudersi con un avviso leggibile entro pochi minuti. La
prova che la richiesta è arrivata è il giornale del turno: il processo scrive la
partenza appena la legge, prima di qualsiasi lavoro lungo. Una richiesta ripetuta
NON SHALL far partire lo stesso turno due volte. Un turno che ha detto di essere
partito NON SHALL mai essere chiuso per il suo silenzio.

Se l'intermediario non risponde affatto il turno resta aperto: non si può sapere
se il giornale è vuoto.

#### Scenario: la richiesta si perde col collegamento
- **GIVEN** un processo vivo e un giornale vuoto
- **THEN** la richiesta SHALL essere rimandata, poi il turno SHALL ripartire una volta in un processo nuovo
- **AND** se anche quello resta muto, SHALL chiudersi con un avviso che dice di rimandare il messaggio

#### Scenario: la copia arriva a turno finito
- **GIVEN** una richiesta rimandata che il processo legge dopo aver chiuso il turno
- **THEN** il turno NON SHALL essere eseguito di nuovo

#### Scenario: il server riparte su un turno mai partito
- **GIVEN** un processo vivo col giornale vuoto all'avvio del server
- **THEN** il processo SHALL essere chiuso e il messaggio ripreso

#### Scenario: un avviso aspetta una chat occupata
- **GIVEN** un avviso automatico rifiutato perché la chat ha un turno in volo
- **THEN** SHALL riprovare non prima di 30 secondi, e NON SHALL andare perso
- **AND** chi ha visto la chat occupata e poi libera PUÒ riprovare subito
