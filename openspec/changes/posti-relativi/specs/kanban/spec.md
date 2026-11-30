## ADDED Requirements

### Requirement: KANBAN-132 — I posti di ogni macchina sono una fetta delle sue risorse, e una card va dove c'è posto

Ogni macchina che prende card (il principale, un nodo, il PC) SHALL ammettere una card solo
se il costo stimato della card (`cardPrices.priceFor`, misurato per progetto e peso) sta nel
budget di quella macchina. Il budget si legge dalle risorse della macchina stessa, con la stessa
manopola di KANBAN-75 («Topics può usare il N% di ciò che è libero»), su RAM e CPU. Per il
principale vale la misura dell'albero di Topics di KANBAN-75. Per un nodo vale la RAM e la CPU
libere che il nodo riporta al principale.

Un numero fisso SHALL valere solo come tetto massimo scelto dall'utente, mai come misura. Sono
numeri fissi di oggi i posti dichiarati di un nodo (`slots`, 6 sul nodo permanente e 4 sul PC) e
il pavimento di memoria del principale (`startGB`, 10 GB). Il pavimento del principale SHALL
essere una frazione della sua RAM, non un numero di GB uguale per ogni macchina.

Il collocamento SHALL scegliere, fra le macchine capaci di eseguire la card, quella con più budget
libero. Una macchina è capace se ha il modello della card, il repo autorizzato e le capacità
richieste (MACHINE-20). Una card NON SHALL restare in attesa della memoria di una macchina mentre
un'altra macchina capace ha budget. Quando nessuna macchina capace ha budget, la card aspetta e la
sua riga dice quale macchina aspetta e quanto manca.

`effectiveSlots` (`server/services/dispatch-overflow.ts`) SHALL ricevere davvero la RAM libera del
nodo. Oggi `overflowMachinesFrom` non la passa, quindi un nodo vale sempre i posti dichiarati.

MISURA: `bun test server/services/dispatch-overflow.test.ts` verde, con questi casi: un nodo con
posti dichiarati 6 e RAM libera per 2 card ne ammette 2; un principale senza budget e un nodo
capace con budget mandano la card al nodo; la mutazione «posti dichiarati invece del budget» fa
rosso; la mutazione «pavimento in GB fissi» fa rosso. Prova dal vivo: una notte con il principale
sotto il pavimento ha zero card in `waiting-memory` che un nodo capace con budget potrebbe
eseguire, letto da `GET /api/dispatch/memory-queue` e dall'elenco delle macchine.

#### Scenario: la notte del 30/11
- **GIVEN** il principale con 7 GB liberi su 32 e il nodo permanente con 22 GB liberi e 2 card al lavoro
- **AND** in todo card che il nodo può eseguire
- **WHEN** gira il dispatcher
- **THEN** quelle card SHALL partire sul nodo
- **AND** nessuna di loro SHALL portare il chip `waiting-memory`

#### Scenario: un nodo piccolo non promette posti che non ha
- **GIVEN** un nodo che dichiara 6 posti ma ha RAM libera per 2 card
- **THEN** il dispatcher SHALL mandargliene al massimo 2
- **AND** la vista delle macchine SHALL mostrare «2 di 6, limitati dalla RAM»

#### Scenario: il tetto scelto dall'utente resta un tetto
- **GIVEN** l'utente che fissa a 3 il tetto del PC
- **WHEN** il PC ha budget per 5 card
- **THEN** il PC SHALL prenderne al massimo 3
