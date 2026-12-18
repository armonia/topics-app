# Posti relativi su ogni macchina, e un inventario di ciò che ogni sessione apre

## Perché

Notte del 30/11, all'01:25. Sul Mac c'erano 15 card in todo ferme con `waiting-memory`. Il Mac aveva
7 GB liberi su 32, e il dispatcher avvia una card solo sopra i 10 GB. Intanto il nodo permanente
usava 2 posti su 6, con 22 GB liberi, e il PC 0 su 4. La notte è andata sprecata per un numero fisso.

Attilio, 30/11 alle 01:30: «il concetto di posti dovrebbe essere relativo, e tutto quello che apre e
consuma una sessione tracciato in modo da gestirlo sempre, frezzarlo o spostarlo».

Cosa c'è già e cosa manca:
- **KANBAN-75** ha la modalità «a budget», cioè una percentuale di ciò che è libero. Però il
  default resta «per numero» e la modalità vale per la macchina del server. Il nodo e il PC hanno
  posti fissi (6 e 4).
- **RES-ATTR-01/02** attribuiscono i processi alla sessione, ma solo per le sessioni del ponte PTY e
  per le pane del browser. Restano fuori le sessioni del motore nativo, le card che girano su un
  nodo, i browser headless, i dev server con le loro porte, le worktree e il loro disco.
- **KANBAN-85** congela il comando più pesante lanciato in background, ma solo con lo swap
  sostenuto, cioè in emergenza. Non esiste un «congela» o un «sposta» come azione normale.

## Cosa cambia

1. **KANBAN-132.** Ogni macchina che prende card ha posti relativi alle sue risorse misurate. Un numero
   fisso, se c'è, resta solo un tetto scelto dall'utente. Una card va alla macchina capace che ha
   budget, e non aspetta mai la memoria di una macchina mentre un'altra capace ha posto.
2. **RES-ATTR-12.** Per ogni sessione, su qualunque macchina, c'è un inventario unico di ciò che ha
   aperto: alberi di processi, browser, dev server e porte, worktree e disco. Per ogni voce c'è
   quanto consuma. Una voce senza padrone si mostra, non sparisce.
3. **RES-ATTR-13.** Ogni voce dell'inventario si congela, si riprende, si chiude o si sposta su
   un'altra macchina, a mano dalla UI o dalla politica automatica. Quando una macchina va oltre il
   budget, prima si sposta ciò che si può spostare, poi si congela ciò che è in background, e solo
   alla fine si rifiuta lavoro nuovo.

## Impatto

Le parti toccate sono:
- il dispatcher: ammissione e collocamento (`server/services/task-dispatcher-*.ts`, `dispatch-memory-queue.ts`);
- l'attribuzione delle risorse (`resource-attribution`);
- il congelamento di KANBAN-85;
- il passaggio di una sessione fra macchine (MACHINE-21, MACHINE-23);
- la vista dei consumi.

Il default di KANBAN-75 passa da «per numero» a «a budget». Chi vuole un numero fisso lo imposta come
tetto.
