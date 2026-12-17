# Peso vivo per card e coda separata per i check pesanti

## Why

La card 709a23c4 (PR #3811, non ancora su main) ha portato il prezzo di una card in
volo a due tempi: 0,1 GB a riposo, il prezzo pieno solo mentre gira un suo check
pesante. Sono ancora due costanti. Attilio, 17/12 notte:

- «il tema del balancer deve essere perfetto e non approssimare ma fare tutto
  dinamicamente tracciando peso.. che fra l'altro appunto potremmo anche mostrare»;
- «non è solo ram ma anche utilizzo cpu disco e rete.. se ha senso tracciarlo senza
  far pesare di più la gestione che il task»;
- «50mb è tantissimo... trovare alternative migliori efficienti, nel caso proporle
  anche a costo di rifare tutto da 0»;
- «il test dovrebbe essere praticamente in una coda separata e fra l'altro gestita
  off, a meno che il test sia leggerissimo».

Una card è un insieme di processi: il turn host nativo (`turn-host.ts`, lanciato dal
broker con la worktree della card come cwd), i comandi dei suoi tool, i suoi check.
Ognuno è una riga di `ps`, e la somma di quelle righe È il peso della card. La sonda
della flotta quella tabella la legge già ogni 4 secondi: misurare la card costa una
passata sul nostro sottoalbero, non un `ps` in più.

## What Changes

1. **Peso vivo per card** (`server/lib/card-live-weight.ts`): memoria, CPU e I/O del
   disco dei processi della card, letti dalla tabella della sonda della flotta a ogni
   giro del dispatcher (10 s). Un processo è della card la cui cartella contiene il suo
   cwd, oppure del padre. La rete NON si misura per processo, per scelta dichiarata
   (design §D3). Il misuratore misura sé stesso e pubblica il suo costo.
2. **L'ammissione usa la somma vera più il picco osservato**: per ogni card in volo
   riserva la crescita ancora possibile, cioè il picco atteso (il suo, o quello misurato
   della sua board se più alto) meno quello che i suoi processi tengono adesso, che la
   memoria disponibile del kernel già esclude. Il voto di una card sul prezzo della sua
   board diventa il suo picco vero, non una quota dell'albero del server.
3. **Coda separata per i check pesanti** (`server/services/heavy-check-lane.ts`): un
   check è leggero solo se le sue ultime corse sono rimaste sotto quanto pesa una card a
   riposo (misurato). Un check pesante o mai misurato va a un runner fuori dal Mac con
   un posto libero, o aspetta in coda: non ricade mai sul Mac finché un runner è
   dichiarato.
4. **Peso vivo visibile**: sulla riga di ogni card in corso (memoria · CPU, tooltip con
   picco, processi, disco, rete non misurata) e nell'intestazione di «In corso» (somma,
   tooltip col costo della misura).
5. **I ~50 MB a riposo** sono il turn host: un runtime Bun intero per turno. Misure e
   alternative in design §D5, con la raccomandazione (un host condiviso per tutti i
   turni) da approvare prima del codice.

## Da decidere

1. **I 50 MB a riposo**: un solo turn host multiplex per tutti i turni nativi (circa
   45 MB una volta + circa 2,3 MB per card) invece di un processo per turno (45 MB per
   card). Perché: è l'unica strada che porta il riposo sotto i 5 MB senza perdere la
   sopravvivenza ai riavvii (o: un Worker per turno, 14 MB per card, isolamento
   migliore).
2. **Il runner fuori dal Mac**: primo runner da costruire, un nodo accoppiato che
   esegue un comando su un commit (rotta nuova sul nodo, il bundle esiste già). Perché:
   la corsia dei nodi c'è (`cloud-nodes`) e la CI di GitHub è già una riga di prova
   separata (o: tradurre i check pesanti nelle righe `github-ci:*` della board).

## Impact

- Spec: `kanban` (KANBAN-159, KANBAN-160, KANBAN-161), `resource-attribution`
  (RES-ATTR-14).
- Codice: `server/lib/card-live-weight.ts`, `card-live-weight-host.ts`,
  `proc-disk-io.ts`; `server/services/dispatch-card-price.ts`,
  `dispatch-card-weight.ts`, `heavy-check-lane.ts`; `server/boot/governor.ts`,
  `dispatcher.ts`; `server/routes/tasks.ts`, `tasks-checks-delivery.ts`;
  `shared/board-contract.ts`; `client/src/components/Board/LiveWeight.tsx`,
  `Card.tsx`.
- Rapporto con #3811: questa change sostituisce il primo tempo costante (0,1 GB) con la
  lettura viva. Se #3811 arriva prima su main, il conflitto è in `reservedMemGB` ed è
  piccolo: con una lettura viva vince la lettura, senza vale il due tempi.
