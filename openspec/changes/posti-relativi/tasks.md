# Tasks

Ogni traccia cita il suo requisito. Una card per traccia; la card è solo la traccia che lo implementa.

- [ ] T1 — KANBAN-132: `overflowMachinesFrom` passa `freeMemoryMb` a `effectiveSlots`, con il test del nodo da 6 posti con RAM per 2 card.
- [ ] T2 — KANBAN-132: il budget di un nodo si calcola con la manopola di KANBAN-75 sulla RAM e la CPU che il nodo riporta. I posti dichiarati diventano un tetto.
- [ ] T3 — KANBAN-132: il pavimento di memoria del principale diventa una frazione della RAM. Il pannello della coda mostra la frazione e i GB.
- [ ] T4 — KANBAN-132: il collocamento sceglie la macchina capace con più budget, e la riga di una card in attesa dice quale macchina aspetta.
- [ ] T5 — RES-ATTR-12: inventario per sessione che copre ponte PTY, motore nativo e card sui nodi, con processi, browser, dev server e porte, worktree e disco; le voci senza padrone in vista.
- [ ] T6 — RES-ATTR-13: le azioni congela, riprendi e chiudi sulle voci, con le regole di KANBAN-85 e la riga nella storia.
- [ ] T7 — RES-ATTR-13: «sposta» per una sessione di card al confine del turno (ramo spinto, transcript consegnato, ripresa sulla destinazione), poi la politica automatica sposta, congela, rifiuta.
