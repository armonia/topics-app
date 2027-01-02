### Requirement: SESSREPLAY-01 - Una sessione di Topics si rigioca senza modello e non può costare di più in silenzio

`session-replay` (`native/server-session-replay`) SHALL rigiocare sul server vero la forma di tre sessioni registrate, una
card, una chat e un canale, con un modello finto che risponde dalla registrazione, e SHALL uscire diverso da zero quando un
numero supera il limite scritto in `bench/session-replay/bounds.json`: prima richiesta, token inviati, token fuori cache, punti
in cui il prefisso della cache si rompe, tempo di avvio, tempo fra un passo e l'altro. Ognuno fallisce da solo. SHALL
misurare allo stesso modo Claude Code senza niente attorno, come confronto e mai come limite. Una registrazione SHALL contenere
solo lunghezze, mai testo di una sessione. Un braccio che la macchina non può misurare SHALL risultare «non misurato», mai zero.

#### Scenario: il prompt di sistema cambia a ogni turno
- **WHEN** una modifica mette nel prompt un valore che cambia da una richiesta all'altra
- **THEN** il controllo nomina la richiesta e il punto in cui la cache si perde, ed esce 1

#### Scenario: una sessione vera diventa registrazione
- **WHEN** la storia di una sessione passa da `session-replay record`
- **THEN** ne restano i numeri di caratteri e nessuna parola

#### Scenario: il programma `claude` non c'è
- **THEN** card e Claude Code risultano «non misurato» e gli altri bracci si misurano lo stesso
