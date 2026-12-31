### Requirement: LAYOUT-47 — Una riga della colonna ha una forma sola, e il suo stato si legge alla fine

Ogni riga della barra laterale (progetto, chat, terminale, pagina, canale, card annidata) SHALL avere la stessa
forma sul computer, sul tablet e sul telefono: freccia o icona, testo, i conti in pillole tonde, fine riga. Tutto ciò
che segue il nome SHALL stare sulla mezzeria della riga, entro un decimo di punto, con una riga di testo o con due.

DUE RIGHE DI TESTO SHALL averle solo chi chiede, chi ha una novità, chi è in errore e chi Topics tiene fermo: tutte le
altre SHALL stare su una, e che un lavoro è in corso lo dicono i puntini. L'ALTEZZA SHALL essere una sola per
ogni riga (cartella, progetto, chat, terminale, pagina), con una riga di testo o con due: 32 px col mouse e 40 col dito.
Una tessera fissata in forma di riga è alta uguale, 44 col dito; la freccia di un progetto risponde comunque su 44. A 390x844 la scena di prova SHALL
mostrare almeno sedici righe intere sopra la barra.

LA RIGA SI COLORA PER INTERO: ambra «ha bisogno di te», blu «da leggere», rosso «errore». Ogni testo, glifo e conto
sul colore SHALL avere un contrasto di almeno 4,5:1, a riposo e sotto il puntatore, nei due temi. La riga davanti SHALL
tenere il suo colore e avere un bordo dell'inchiostro della riga; il fuoco da tastiera SHALL essere un secondo bordo,
fuori. Un progetto chiuso SHALL avere il colore dello stato più urgente di ciò che nasconde; aperto SHALL restare grigio
e portare quel colore nel solo numero. Quel numero SHALL essere quante righe sotto di lui
hanno qualcosa per la persona, una ciascuna, comprese quelle con una domanda fissata. Una tessera fissata SHALL usare gli stessi colori. Dove la colonna della freccia
è vuota, chi chiede SHALL avere la campanella e chi è in errore il triangolo: la forma accanto al colore.

I conti di una riga (domande, sotto-agenti, card, pagine, server accesi; per un progetto la sua board) SHALL stare
ognuno nella sua pillola con l'icona, tutte alte uguali; il numero dello stato SHALL essere una pillola piena. La seconda
riga SHALL dire cosa chiede («Ti chiede: …»), cosa è andato male («Errore: …») o il messaggio da leggere.

IL NOME VINCE. Quando non ci sta tutto, SHALL uscire prima l'orario, intero, poi le pillole una alla volta, la meno
urgente prima; il nome SHALL tenere comunque le sue prime sedici lettere. La prima pillola resta sempre e il suo
suggerimento le dice tutte. Decide il CSS, senza misure in JavaScript.

Col mouse i comandi SHALL comparire sopra la fine della riga, senza spostare niente e senza coprire le pillole. Il «+» di
un progetto compare prima delle pillole (LAYOUT-46). Col
dito NON SHALL essere in vista su una riga a riposo: stanno nel menu della pressione lunga, che comprende «Chiudi».

#### Scenario: una riga ferma e una che ha bisogno di te
- **GIVEN** una chat ferma, una che ha fatto una domanda, una al lavoro, una finita male e una finita da leggere
- **WHEN** la colonna si disegna a 256 px, su un tablet a 834 e su un telefono a 390
- **THEN** ogni riga ha al più un segno, il tempo sta a un passo dal suo segno qualunque sia la sua lunghezza, e i tempi
  finiscono sulla stessa linea
- **AND** la riga che chiede è ambra per intero e la sua seconda riga è «Ti chiede:» con la domanda, quella da leggere è
  blu, quella finita male rossa, e le altre due stanno su una riga di testo sola

#### Scenario: un'altezza sola
- **GIVEN** righe di una e di due righe di testo, di progetto, chat, terminale e card annidata
- **WHEN** la colonna si disegna col mouse o col dito
- **THEN** ogni riga è alta 32 px col mouse e 40 col dito

#### Scenario: più conti che spazio
- **GIVEN** una chat dal nome lungo con sotto-agenti, card e pagine, a 256 px
- **THEN** si leggono almeno sedici lettere del nome, l'orario è uscito, e resta intera la pillola più urgente
- **AND** il suo suggerimento dice tutti i conti
