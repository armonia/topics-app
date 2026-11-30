## ADDED Requirements

### Requirement: RES-ATTR-12 — Ogni sessione ha un inventario unico di ciò che ha aperto, su qualunque macchina

Per ogni sessione, il server SHALL tenere un inventario unico di ciò che la sessione ha aperto e
di quanto consuma. Vale per le sessioni del ponte PTY, per quelle del motore nativo e per le card
che girano su un nodo, che riportano l'inventario al principale. Il server SHALL tenerlo a
prescindere dalla macchina che ospita la sessione.

Le voci sono:
- gli alberi di processi, in primo piano e in background, con RAM e CPU;
- i browser headless e le pane del browser (RES-ATTR-02);
- i dev server con le porte in ascolto;
- le worktree e le cartelle temporanee, con il disco che occupano.

Ogni voce SHALL avere un padrone solo: lo stesso pid non si fattura a due sessioni (RES-ATTR-01).
Una voce di cui non si trova il padrone SHALL comparire come «senza padrone», con pid, porta o
percorso, e non SHALL mai sparire dal conto. L'inventario SHALL essere leggibile in due modi: per
macchina e per sessione, nella vista dei consumi e dalle API. La copertura SHALL essere dichiarata:
una voce non misurabile risulta «non misurata», mai zero.

MISURA: `bun test server/lib/session-inventory.test.ts` verde. Una sessione che lancia un comando in
background, un browser headless e un dev server vede tre voci con il suo nome. La mutazione «solo
il processo di testa del PTY» fa rosso. Prova dal vivo: sul Mac e sul nodo, la somma
dell'inventario più le voci senza padrone spiega l'uso di Topics misurato da KANBAN-75, con uno
scarto sotto il 10%.

#### Scenario: un dev server lasciato acceso da una card
- **GIVEN** una card che ha avviato un dev server sulla porta 5173 e poi ha consegnato
- **WHEN** si apre la vista dei consumi
- **THEN** la voce SHALL comparire sotto quella card con porta, RAM e CPU
- **AND** SHALL restare visibile finché il processo vive, anche dopo la fine della card

#### Scenario: un processo che nessuno reclama
- **GIVEN** un processo del nostro albero il cui padre è morto
- **THEN** SHALL comparire fra le voci «senza padrone» col suo pid e il comando, non sparire

### Requirement: RES-ATTR-13 — Ogni voce dell'inventario si congela, si riprende, si chiude o si sposta

Ogni voce dell'inventario SHALL offrire, dalla UI e dalle API, le azioni che la sua natura permette:
- **congela** e **riprendi**: SIGSTOP e SIGCONT dell'albero. Valgono le regole di KANBAN-85: mai un
  comando in primo piano, mai il CLI, mai il server;
- **chiudi**;
- **sposta**, per una sessione di card o di chat. La sessione si ferma al confine di un turno,
  spinge il ramo della sua worktree e consegna il transcript alla macchina di destinazione, che la
  riprende da lì (MACHINE-21, MACHINE-23).

Quando una macchina va oltre il suo budget (KANBAN-132), la politica automatica SHALL procedere in
quest'ordine:
1. spostare le sessioni che si possono spostare verso una macchina capace con budget;
2. congelare le voci in background;
3. solo alla fine, smettere di ammettere lavoro nuovo.

Ogni azione, a mano o automatica, SHALL lasciare una riga nella storia della sessione, con chi l'ha
fatta e quanta RAM o CPU ha liberato, misurata dopo.

MISURA: `bun test server/lib/session-inventory-actions.test.ts` verde. Il congelamento di un comando
in primo piano viene rifiutato. Lo spostamento di una card ferma fra due turni la riprende sulla
destinazione con lo stesso ramo. La mutazione «la politica rifiuta prima di spostare» fa rosso.
Prova dal vivo: una notte con il Mac oltre il budget e il nodo libero, nessuna card resta in
attesa di memoria sul Mac.

#### Scenario: il Mac è pieno e il nodo è libero
- **GIVEN** il Mac oltre il budget, una card in background che si può spostare e il nodo con budget
- **WHEN** gira la politica automatica
- **THEN** la card SHALL essere spostata sul nodo al primo confine di turno
- **AND** nessuna voce SHALL essere congelata finché lo spostamento basta

#### Scenario: congelare a mano un browser headless
- **GIVEN** un browser headless di una sessione che consuma 2 GB
- **WHEN** l'utente preme «congela» sulla sua riga
- **THEN** l'albero SHALL fermarsi e la riga SHALL dire «congelato», con il tasto «riprendi»
