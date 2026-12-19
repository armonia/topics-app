# Flotta: ammissione sul peso previsto, posto libero alla consegna, card in coda dove c'è posto

## Perché
- Alle 04:51 della notte del 18/12/2026 il PC teneva 5 card in coda con 0 al lavoro da due ore, e il dispatcher gliene mandava altre: la coda del nodo aspetta il suo guardiano «una card pesante alla volta» e non migra mai (`reassignFromForbidden` non guarda il carico).
- Nello stesso momento 15 card appuntate al Cloud aspettavano il freno di ritmo del cloud con il Mac fermo.
- Un nodo prezzava ogni card a 4 GB anche quando gira sul motore nativo, che ne pesa una frazione.
- Un giro spostava al massimo 2 card per tutte le macchine insieme: un cloud con 31 posti liberi ne riceveva una per giro.

## Stato dell'arte
Borg e Kubernetes ammettono sulla richiesta (requests) contro il limite della macchina, con bin packing e preemption per priorità; Ray dà risorse frazionarie, così una card leggera vale una frazione di una pesante. Qui si prende la richiesta prevista (picco misurato o prezzo del tipo di lavoro), lo spargimento sulla macchina più libera (LeastAllocated) e l'ordine per urgenza, senza preemption delle card già al lavoro.

## Cosa cambia
- **Peso previsto** (`dispatch-fleet-plan.ts`): il picco misurato della card (`card-memory-peaks.ts`) quando c'è, altrimenti il prezzo del tipo di lavoro: nativo 1 GB, CLI 4 GB, pesante 6 GB. I posti di un nodo (`effectiveSlots`) si contano su quel peso, non su 4 GB fissi.
- **Tetto per macchina** (`overflowCardToFreeSeat`): un giro manda al massimo 2 card a OGNI macchina, non 2 in tutto.
- **Work stealing**: una card che il dispatcher ha messo su una macchina (mai una che una persona ha appuntato) e che aspetta da oltre 10 minuti su una macchina piena o frenata dal ritmo del cloud va su un'altra macchina con posto; la macchina lasciata resta esclusa per 30 minuti. Lo stesso per una corsa che il nodo tiene nella sua coda da oltre 10 minuti: si cancella sul nodo e riparte dove c'è posto, col tentativo rimborsato.
- **Simulazione sul dispatcher vero**: 3 macchine e 20 card di peso e priorità diversi passano dal dispatcher (non da un modello), con consegne tra un giro e l'altro. Il work stealing controlla requires, modello e Mac bridge prima di liberare la card.
- Una card consegnata non tiene posto: lo faceva già `countOnMachine`, il piano lo modella.

## Barra
- `openspec validate fleet-weight-admission --strict` esce 0.
- Simulazione (`dispatch-fleet-plan.simulation.test.ts`), 3 macchine e 20 card di peso diverso: nessuna macchina oltre il budget di memoria; nessuna card in coda mentre un'altra macchina idonea ha posto; una card consegnata libera il posto entro un giro; la card urgente parte prima delle altre.
- Test sul dispatcher vero (`task-dispatcher-overflow-steal.test.ts`, `dispatch-overflow.cpu-brake.test.ts`, `task-dispatcher-overflow.test.ts`), rossi sulla base.

## Fuori
- Le card avviate per ora su una notte vera, prima e dopo: si misurano solo dopo l'atterraggio.
- Il pavimento di memoria del Mac per le card del motore nativo: card a parte.
- La preemption di una card già al lavoro per far posto a una urgente.
