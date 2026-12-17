# Delta: kanban — il peso vivo di una card decide, si vede, e i check pesanti girano fuori

## ADDED Requirements

### Requirement: KANBAN-159 — L'ammissione riserva la crescita misurata di ogni card in volo, non un prezzo

Per ogni card locale in volo con una lettura del peso vivo, la riserva di memoria
SHALL essere `max(0, piccoAtteso − memoriaOra)`, con `piccoAtteso` il più alto fra il
picco osservato della card e il peso misurato della sua board, e la riserva totale SHALL
essere la loro somma. Nessuna costante SHALL sostituire la lettura di una card che ne ha
una.

#### Scenario: due card con letture diverse riservano cifre diverse
- **GIVEN** la card A con 0,3 GB adesso e picco 1,5 GB, e la card B con 1,0 GB adesso e picco 1,0 GB, della stessa board misurata a 0,8 GB
- **WHEN** l'ammissione calcola la riserva
- **THEN** A SHALL riservare 1,2 GB, B SHALL riservare 0 GB
- **AND** la riserva totale SHALL essere 1,2 GB

#### Scenario: la riserva segue la lettura
- **GIVEN** una card con 0,3 GB adesso e picco 1,5 GB
- **WHEN** un minuto dopo la sua lettura dice 1,4 GB adesso
- **THEN** la sua riserva SHALL scendere da 1,2 a 0,1 GB

#### Scenario: una board ancora senza card misurate
- **GIVEN** una card con lettura viva di una board che non ha ancora card pesate
- **THEN** il suo picco atteso SHALL essere il prezzo della board, finché le prime card non sono pesate

#### Scenario: il voto sulla board è il picco della card
- **WHEN** una card in volo finisce il turno
- **THEN** il suo voto sul peso della board SHALL essere il picco dei suoi processi, non una quota dell'albero del server

#### Scenario: un prezzo fisso non passa
- **WHEN** la riserva di una card con lettura viva viene sostituita da un prezzo fisso
- **THEN** i test di questo requisito SHALL diventare rossi

### Requirement: KANBAN-160 — I check pesanti hanno una coda propria che gira fuori da questa macchina

Un check pre-review SHALL girare su questa macchina solo se le sue ultime corse sono
rimaste sotto il peso misurato di una card a riposo. Un check pesante o mai misurato
SHALL andare a un runner fuori dalla macchina con un posto libero, o aspettarlo, e NON
SHALL girare qui finché un runner è dichiarato. La riga SHALL dire dove è girato.

#### Scenario: un check mai misurato va fuori
- **GIVEN** un runner fuori dalla macchina con un posto libero e un check mai misurato
- **WHEN** il giro dei check lo esegue
- **THEN** il check SHALL girare sul runner
- **AND** su questa macchina `ps` NON SHALL mostrare il suo comando, né prima né durante

#### Scenario: nessun runner libero
- **GIVEN** runner dichiarati, tutti occupati, e un check pesante
- **THEN** il check SHALL aspettare finché un runner si libera, senza girare qui

#### Scenario: nessun runner si libera in tempo
- **GIVEN** runner dichiarati, tutti occupati fino al tempo massimo del check
- **THEN** il check SHALL tornare NON MISURATO, senza girare qui

#### Scenario: un check leggerissimo resta qui
- **GIVEN** un check le cui ultime corse sono rimaste sotto il peso di una card a riposo
- **THEN** SHALL girare su questa macchina

#### Scenario: nessun runner dichiarato
- **GIVEN** nessun runner fuori dalla macchina
- **THEN** ogni check SHALL girare qui come prima

### Requirement: KANBAN-161 — Il peso vivo di ogni card in corso si vede nella board

La riga di ogni card in corso con una lettura SHALL mostrare la memoria dei suoi
processi e, quando misurata, la CPU. Il tooltip SHALL dire picco, processi, disco e che
la rete non è misurata. L'intestazione della colonna «In corso» SHALL mostrare la somma
della memoria, con CPU e costo della misura nel tooltip. Una cifra non misurata NON
SHALL essere disegnata come zero.

#### Scenario: una card letta
- **GIVEN** una card in corso con 0,41 GB e CPU 12%
- **THEN** la sua riga SHALL mostrare «0,41 GB · 12%»

#### Scenario: una card letta una volta sola
- **GIVEN** una card la cui CPU non ha ancora una finestra
- **THEN** la riga SHALL mostrare solo la memoria
