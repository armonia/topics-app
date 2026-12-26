### Requirement: SYSTEM-DISK-07 — Topics misura cosa occupa il disco, voce per voce, senza togliere niente

Il server SHALL tenere un registro di voci di spazio: le cache degli strumenti di sviluppo
trovati sulla macchina e le cartelle di Topics. Ogni voce SHALL dire quanto pesa, cosa
succede a toglierla, se si rigenera da sola e con quale comando dello strumento si pulisce.
La posizione di una cache SHALL venire dallo strumento o dalle sue variabili documentate,
mai da un percorso di una persona; uno strumento assente NON SHALL comparire.

Una voce che non si rigenera, o il cui strumento non ha un comando che tolga solo ciò che si
rigenera, SHALL essere solo mostrata, col motivo. La cartella della persona, o una che la
contiene, NON SHALL mai contare come cache.

La misura SHALL andare una voce alla volta, fuori dal processo del server e a priorità
minima, partendo dalla lettura più vecchia; ogni peso SHALL essere salvato appena letto. Una
lettura fallita SHALL risultare «non misurata», mai zero. Il disco SHALL risultare scarso
sotto la stessa soglia che ferma le nuove cartelle di lavoro.

#### Scenario: cache spostata
- **GIVEN** uno strumento configurato con la cache in un'altra cartella
- **THEN** SHALL essere misurata quella cartella

#### Scenario: progetti collegati alla cache di bun
- **GIVEN** una cache di bun che contiene `links`
- **THEN** la voce SHALL essere solo mostrata, col motivo

#### Scenario: riavvio a metà del giro
- **GIVEN** una voce già misurata e una no
- **WHEN** il server riparte
- **THEN** SHALL essere misurata per prima quella mancante

#### Scenario: la lettura fallisce
- **GIVEN** una cartella che non si riesce a misurare
- **THEN** il peso SHALL essere assente, non zero
