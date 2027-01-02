### Requirement: LAYOUT-51 — Un fatto, un segnale: lo stesso colore, segno e parole su ogni superficie

Riga, tab, tessera, card, progetto, cartella chiusa, telefono, campanella e fondo della chat SHALL leggere lo stato da una
tabella sola (`client/src/lib/rowState.ts`), nell'ordine in cui vince:

| fatto | colore | segno | parole |
| --- | --- | --- | --- |
| ti chiede, con l'agente fermo o al lavoro | ambra piena | campanella se l'agente è fermo su di te, fumetto con «?» se va avanti | «Ti chiede: …» |
| errore non visto | rosso pieno | triangolo | «Errore: …» |
| al lavoro | nessuno | il segno che si muove | cosa fa |
| novità | blu pieno | nessuno | l'ultima frase |
| in attesa di una PR, una card, un orario, un posto, un altro agente | nessuno | clessidra grigia | «Aspetta: …» nella chat e sulla card; nella colonna solo nel suggerimento |
| letta e ferma | nessuno | nessuno | l'orario |

Una domanda SHALL accendere la sua riga, la sua tab e la sua tessera anche mentre l'agente lavora, e il segno di lavoro SHALL
restare accanto al nome: i due fatti si leggono insieme. L'ambra e i segni della domanda SHALL dire soltanto questo, e
un'attesa NON SHALL mai essere ambra. Una chat che dichiara di aspettare la persona dell'app, per nome, le chiede: ambra, con ciò che
chiede; un turno aperto e fermo in attesa di una risposta chiede anche se la domanda
è scritta sulla sua card; se aspetta un'altra persona o un'altra chat è un'attesa come le altre. «Va avanti» vuol dire che un turno, un comando, un
agente o una card di quella chat è ancora in corso: una domanda aperta di una chat ferma ha la campanella.

IL SEGNO STA IN TESTA dove la colonna della freccia è libera, e al posto dell'icona di una card sotto la sua chat; dove in
testa c'è già una freccia, un marchio o l'icona di un progetto SHALL stare dopo il nome, dentro la pillola del numero; una
sola domanda di una sola chat è il segno senza numero. Su una
tab SHALL stare nel suo unico posto in fondo.

NELLA COLONNA UN'ATTESA È LA CLESSIDRA E BASTA. Una riga che aspetta SHALL avere una riga di testo sola: il nome, la clessidra e i
numeri che ha già. Vale per chat, righe figlie, card annidate, terminali, tessere fissate, e per cartelle e progetti chiusi. Il nome
intero e cosa aspetta SHALL stare nel suggerimento della clessidra e nella sua etichetta per chi usa un lettore di schermo. Nessuna
riga della colonna SHALL scrivere «Aspetta», nemmeno una con una novità: lì la seconda riga è l'ultima frase.

UNA FONTE SOLA PER L'ATTESA. La clessidra di una chat e la riga sopra il suo campo SHALL dire la stessa attesa con le stesse
parole (CHAT-WORK-02), e le card quella che dice il server. Un comando della chat che gira è lavoro, non attesa. Una chat che
aspetta soltanto NON SHALL contare fra chi lavora nei totali di chi la contiene; chiusi, un progetto e una cartella SHALL
mostrare la clessidra se dentro qualcuno aspetta e niente di più urgente c'è.

CHI CEDE IL POSTO. Su una riga con due righe di testo la seconda SHALL usare tutta la larghezza, fino al bordo: pillole e orario
stanno solo accanto al nome. Se la riga chiede, ha una novità o un errore SHALL andarsene, in quest'ordine: dove lavora (il worktree),
che resta nel suggerimento e nel menu; i numeri di pagine, card, sotto-agenti e server, che restano come sola icona; poi le icone,
una alla volta. Una pagina in uso da un agente è la sua icona senza numero, e il numero di ciò che serve alla persona NON SHALL
andare via. Il nome SHALL tenere le sue prime sedici lettere a 256 e a 288.

Chi chiede e intanto va avanti SHALL dirlo accanto al nome: i puntini, con quanti agenti lavorano, o la clessidra se aspetta altro.

UNA PAGINA GUIDATA DA UN AGENTE SHALL far girare il globo, sulla riga della chat, sul progetto e sulla cartella che la contengono, sulla
card, sulla sua tab e in fondo alla chat, che la pagina sia in vista in una finestra o in nessuna (NATDEL-06). Si muove un elemento
solo, con la sola trasformazione, senza un orologio dell'app e senza ridisegnare la riga; fuori vista è fermo, e con «riduci movimento»
il globo è pieno. Non è ambra: non tocca alla persona. Al passaggio dice il sito e che cosa fa l'agente.

Chi aspetta per nome la persona dell'app SHALL contare una cosa chiesta su ogni numero dell'app: riga, tab, campanella, Dock,
«Chat ferme».

Una superficie che sceglie da sé l'ambra o quei segni SHALL far cadere la prova, e così una campanella «ti chiede» disegnata in un
altro colore: la porta «Chat ferme» del telefono, che ha un numero blu, tiene il cerchio col punto esclamativo.

#### Scenario: chiede mentre lavora
- **GIVEN** una chat al lavoro con una domanda fissata
- **THEN** la sua riga e la sua tab sono ambra, col fumetto in testa e «Ti chiede: …», e i puntini del lavoro restano accanto al nome
- **WHEN** l'agente si ferma su una domanda
- **THEN** il segno diventa la campanella

#### Scenario: aspetta una card
- **GIVEN** una chat ferma che ha aperto una card ancora in corso
- **THEN** la sua riga resta neutra e su una riga di testo sola, con la clessidra in testa, alta come una riga a riposo
- **AND** la clessidra, al passaggio e per un lettore di schermo, dice il nome della chat e «Aspetta: …» col nome della card, le stesse
  parole del fondo della chat

#### Scenario: una superficie fuori dalla tabella
- **GIVEN** un componente di quelle superfici che scrive `amber-500` o disegna la campanella da sé
- **THEN** `tests/unit/one-fact-one-signal.test.ts` cade e lo nomina

> Tests: `client/src/lib/rowState.test.ts`, `client/src/components/Sidebar/WaitSign.test.tsx`, `client/src/state/chatStandsWaiting.test.ts`, `tests/unit/one-fact-one-signal.test.ts`, `tests/e2e/one-fact-one-signal.spec.ts`.
