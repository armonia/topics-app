### Requirement: LAYOUT-47 — Una riga della colonna ha una forma sola, e il suo stato si legge alla fine

Ogni riga della barra laterale (progetto, chat, terminale, pagina, canale, card annidata) SHALL avere la stessa
forma sul computer, sul tablet e sul telefono: freccia o icona, testo, una capsula di conti, fine riga. Tutto ciò
che segue il nome SHALL stare sulla mezzeria della riga, entro un decimo di punto, con una riga di testo o con due.
Le altezze SHALL essere due sole: una riga di testo 34 px col mouse e 44 col dito, due righe 40 e 48. Una chat
SHALL tenere sempre l'altezza di due, così quando ha qualcosa da dire nessuna riga si sposta.

I conti di una riga (domande, sotto-agenti, card, pagine, server accesi; per un progetto la sua board) SHALL stare in UNA
capsula: stessi glifi, stessa altezza, stesso carattere. SHALL avere un colore solo il conto che aspetta la
persona, e SHALL venire per primo. Il nome SHALL tenere le sue prime sedici lettere: i segmenti che non ci stanno
accanto escono interi, il meno urgente prima; il primo resta sempre e il suo suggerimento li dice tutti. Decide
il CSS, senza misure in JavaScript.

Alla fine della riga SHALL esserci UNO stato solo, distinto dalla forma prima che dal colore, e il tempo di
quello stato: «ha bisogno di te» (disco ambra pieno con la campanella), «errore» (triangolo rosso e la parola),
«al lavoro» (il quadratino che si muove), «da leggere» (pallino blu, senza numero), oppure niente e l'ultima
attività. L'ambra SHALL voler dire soltanto «ha bisogno di te». Una riga che ha bisogno della persona SHALL avere
anche un velo dello stesso ambra sotto il testo, qualunque fondo abbia, e la sua seconda riga SHALL dire cosa
chiede («Ti chiede: …») al posto dell'ultimo messaggio; nessun'altra riga SHALL avere un fondo di stato. Un
progetto chiuso SHALL dire lo stato più urgente di ciò che nasconde, con gli stessi segni e quante righe ne
parlano; aperto SHALL tacere ciò che le sue righe già dicono. Una tessera fissata SHALL usare gli stessi segni.

Col mouse i comandi SHALL comparire sopra la fine della riga, senza spostare niente e senza coprire la capsula. Col
dito NON SHALL essere in vista su una riga a riposo: stanno nel menu della pressione lunga, che comprende «Chiudi».

#### Scenario: una riga ferma e una che ha bisogno di te
- **GIVEN** una chat ferma, una che ha fatto una domanda, una al lavoro, una finita male e una finita da leggere
- **WHEN** la colonna si disegna a 256 px, su un tablet a 834 e su un telefono a 390
- **THEN** ogni riga ha al più un segno, i segni stanno in una colonna sola e i tempi finiscono sulla stessa linea
- **AND** solo la riga che ha fatto la domanda ha il velo, e la sua seconda riga è «Ti chiede:» con la domanda

#### Scenario: più conti che spazio
- **GIVEN** una chat dal nome lungo con sotto-agenti, card e pagine, a 256 px
- **THEN** si leggono almeno sedici lettere del nome, la capsula mostra il conto più urgente intero e nessuno a metà
- **AND** il suo suggerimento dice tutti i conti
