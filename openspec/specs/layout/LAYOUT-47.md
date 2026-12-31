### Requirement: LAYOUT-47 — Una riga della colonna ha una forma sola, e il suo stato si legge accanto al nome

Ogni riga della barra laterale (cartella, progetto, chat, terminale, pagina, canale, card annidata) SHALL avere la stessa
forma sul computer, sul tablet e sul telefono: freccia o icona, nome, segno dello stato, i conti in pillole tonde, fine riga.
Le pillole e l'orario SHALL stare sulla mezzeria della riga, entro un decimo di punto, con una riga di testo o con due.

LO STATO SEGUE IL NOME. Il segno (al lavoro, ti chiede, da leggere, errore) SHALL stare 6 px dopo l'ultima lettera,
sulla mezzeria del nome, su ogni tipo di riga. Se il nome si taglia SHALL restare in vista subito dopo i puntini: è il nome
a cedere, mai il segno.

UNA LINEA SOLA A DESTRA. Le pillole e gli orari SHALL finire sulla stessa verticale, a qualunque profondità: una riga
con pillole finisce con l'ultima, una senza finisce col suo orario, e le due cose NON SHALL stare insieme. Fa eccezione,
col dito, la sola riga davanti, che tiene il suo cerchio in fondo.

DUE RIGHE DI TESTO SHALL averle solo chi chiede, chi ha una novità, chi è in errore e chi Topics tiene fermo: tutte le
altre SHALL stare su una, e che un lavoro è in corso lo dicono i puntini e la linea del tempo sul bordo basso, che non è
una riga di testo e non cambia l'altezza (KANBAN-WORK-METER-02). L'ALTEZZA SHALL essere una sola per
ogni riga (cartella, progetto, chat, terminale, pagina), con una riga di testo o con due: 32 px col mouse e 40 col dito.
Una tessera fissata in forma di riga è alta uguale, 44 col dito; la freccia di un progetto risponde comunque su 44. A 390x844 la scena di prova SHALL
mostrare almeno sedici righe intere sopra la barra.

LA RIGA SI COLORA PER INTERO: ambra «ha bisogno di te», blu «da leggere», rosso «errore». Ogni testo, glifo e conto
sul colore SHALL avere un contrasto di almeno 4,5:1, a riposo e sotto il puntatore, nei due temi. La riga davanti SHALL
tenere il suo colore e avere un bordo dell'inchiostro della riga; il fuoco da tastiera SHALL essere un secondo bordo,
fuori. Un progetto chiuso SHALL avere il colore dello stato più urgente di ciò che nasconde; aperto SHALL restare grigio
e portare quel colore nel solo numero. Una tessera fissata SHALL usare gli stessi colori e lo stesso numero. Dove la colonna della freccia
è vuota, chi chiede SHALL avere la campanella e chi è in errore il triangolo: la forma accanto al colore.

I conti di una riga (domande, server accesi, agenti fuori da Topics, sotto-agenti, pagine, card) SHALL stare
ognuno nella sua pillola con l'icona, tutte alte uguali, sempre in quest'ordine: le card in fondo, prima di loro le
pagine, prima ancora i sotto-agenti, così la stessa icona cade sulla stessa verticale. Il numero dello stato SHALL essere una
pillola piena. Le card SHALL essere tutte quelle aperte; quante aspettano la persona lo dice il suggerimento. Aspetta la
persona solo la card che la Board conta come sua: una in revisione che va avanti da sola NON SHALL accendere la pillola della
sua chat, così le card in attesa di un progetto sono la somma di quelle delle sue chat più quelle che nessuna chat ha aperto. Su un progetto e
su una cartella la pillola delle card SHALL dire gli stati al posto del totale, con al più due numeri divisi da un filo: prima quante
aspettano la persona (ambra), poi quante lavorano (azzurro), come il tasto Board; il totale e ogni stato stanno nel suggerimento. Se
nessuna aspetta e nessuna lavora SHALL dire il totale. Su una riga colorata i due numeri hanno l'inchiostro della riga. La seconda
riga SHALL dire cosa chiede («Ti chiede: …»), cosa è andato male («Errore: …») o il messaggio da leggere.

I TOTALI SUI PADRI. Una cartella, un progetto e una chat con altre sotto SHALL dire la somma di ciò che contengono, a
ogni livello, ogni cosa una volta sola, chiusi e aperti allo stesso modo: i sotto-agenti, le pagine (quelle nelle finestre
delle chat e quelle aperte come tab; una nuova tab vuota non lo è), le card. Un progetto conta anche le card della sua board che
nessuna chat ha aperto. Quante righe lavorano, il padre compreso se lavora, SHALL stare accanto ai puntini; con una sola i puntini bastano.
Se c'è anche qualcosa per la persona, prima il suo numero colorato, poi i puntini, più quieti.

IL NUMERO PER LA PERSONA È UNO SOLO, A OGNI LIVELLO: quante righe hanno qualcosa per lei, una ciascuna (chi è fermo su di lei o le
chiede, chi ha finito ed è da leggere, chi è in errore). Su una cartella, un progetto e una chat madre SHALL essere la somma delle
righe che contengono, sé compresa se ha qualcosa, uguale aperti e chiusi; una riga in due posti conta una volta, una archiviata
mai; una silenziata conta come la sua riga, che resta accesa (MUTE-01); un canale conta uno se ha messaggi non letti, e come errore se non risponde; una chat che chiede e non ha una riga conta sulla prima riga sopra di lei. Il colore SHALL essere quello dello
stato più urgente, e il suggerimento SHALL dire la composizione («2 chiedono, 2 da leggere, 1 errore») coi primi nomi. Una chat
madre SHALL averlo quando una delle sue ha qualcosa, e NON SHALL cambiare colore per questo: al lavoro tiene i suoi puntini. Una
chat senza altre sotto dice quante domande o messaggi ha.

Aperto, il padre SHALL
essere più quieto delle sue righe, con un contrasto di almeno 4,5:1. I totali SHALL partire dalle righe disegnate, mai da tutte le chat.

IL NOME VINCE, E CHI LAVORA SI LEGGE SEMPRE. Su una riga stretta SHALL restare il nome, il segno dello stato, i puntini con
quante righe lavorano, e le card che aspettano la persona. Il resto SHALL uscire uno alla volta, intero, in quest'ordine: gli agenti
fuori da Topics e i server, il secondo numero delle card (chi lavora), le pagine, i sotto-agenti; l'orario, che c'è solo senza
pillole, esce prima del nome. Se nessuna card aspetta la persona, il loro totale esce prima che i puntini tolgano una lettera al
nome di un progetto o di una cartella, o le prime sedici a quello di una chat madre. Il nome di una chat SHALL tenere comunque le
sue prime sedici lettere; quello di un progetto o di una cartella SHALL restare intero (LAYOUT-46). Una pillola resta sempre, le
domande se ci sono, se no le card, e il suo suggerimento le dice tutte. Decide il CSS, senza misure in JavaScript.

Col mouse i comandi SHALL comparire subito prima delle pillole, o al posto dell'orario, senza spostare niente (LAYOUT-46). Col
dito NON SHALL essere in vista su una riga a riposo, e nemmeno sulle porte Agenti e Board: stanno nel menu della pressione
lunga, che comprende «Chiudi». Durante il conto alla rovescia il cerchio SHALL tornare, per annullare.

UN RAGGIO SOLO. Le schede della colonna e i riquadri delle sezioni nella barra del progetto SHALL avere lo stesso raggio, 8 px.

#### Scenario: una riga ferma e una che ha bisogno di te
- **GIVEN** una chat ferma, una che ha fatto una domanda, una al lavoro, una finita male e una finita da leggere
- **WHEN** la colonna si disegna a 256 px, su un tablet a 834 e su un telefono a 390
- **THEN** ogni riga ha al più un segno, a un passo dal nome qualunque sia la sua lunghezza, e pillole e tempi
  finiscono sulla stessa linea
- **AND** la riga che chiede è ambra per intero e la sua seconda riga è «Ti chiede:» con la domanda, quella da leggere è
  blu, quella finita male rossa, e le altre due stanno su una riga di testo sola

#### Scenario: un'altezza sola
- **GIVEN** righe di una e di due righe di testo, di progetto, chat, terminale e card annidata
- **WHEN** la colonna si disegna col mouse o col dito
- **THEN** ogni riga è alta 32 px col mouse e 40 col dito

#### Scenario: più conti che spazio
- **GIVEN** una chat dal nome lungo con sotto-agenti, card e pagine, a 256 px
- **THEN** si leggono almeno sedici lettere del nome, l'orario è uscito, e resta intera la pillola che resta sempre
- **AND** il suo suggerimento dice tutti i conti

#### Scenario: la board di un progetto in una pillola
- **GIVEN** un progetto con dodici card che aspettano la persona, tre al lavoro e altre in coda
- **THEN** la sua pillola dice 12 e 3, in quest'ordine e coi due colori, e il suggerimento dice il totale e ogni stato
- **WHEN** il nome ha bisogno di quel posto
- **THEN** esce il secondo numero, intero, poi le pagine e i sotto-agenti, e il nome non perde una lettera
- **AND** i puntini con quante righe lavorano restano

#### Scenario: il padre è la somma delle sue righe
- **GIVEN** una cartella con due progetti, uno con chat al lavoro, sotto-agenti, card e pagine a più livelli
- **THEN** ogni numero del progetto è la somma di quelli delle sue righe, e ogni numero della cartella la somma dei progetti
- **WHEN** il progetto e la cartella si chiudono
- **THEN** i numeri restano gli stessi

#### Scenario: chi ha qualcosa per te, dalla chat alla cartella
- **GIVEN** in una cartella un progetto con una chat che chiede, una da leggere, una in errore, una al lavoro con una domanda
  fissata e una madre al lavoro con sotto una chat da leggere
- **THEN** la madre dice 1 in blu accanto ai puntini e la sua riga resta senza colore
- **AND** il progetto dice 5 in ambra e la cartella lo stesso, aperti e chiusi, e il suggerimento dice «2 chiedono, 2 da leggere, 1 errore»
