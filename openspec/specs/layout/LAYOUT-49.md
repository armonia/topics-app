### Requirement: LAYOUT-49 — Gli avvisi di sistema stanno in un posto solo, uno in vista, spiegati

Ciò che riguarda l'app e il computer, e non il lavoro (collegamento, scritture ferme, server che non parte da solo,
computer carico, limite del piano, chiave di firma, nuova versione, app ricostruita), SHALL comparire in un posto
solo: una riga in fondo alla colonna, sopra il tasto della persona e fuori dallo scorrimento; sul telefono sopra i
tasti; con la colonna chiusa in fondo sotto i pannelli. Senza avvisi NON SHALL esserci né la riga né il suo spazio.

SHALL essere in vista un avviso, il più grave (prima ciò che è rotto, poi ciò che aspetta, poi ciò che è solo da
sapere), con «+N» se altri aspettano dietro. La riga SHALL essere alta quanto una tab, 34 px col mouse e 44 col
dito, uguale per ogni avviso, e SHALL dire cosa succede e fino a quando. Un tocco SHALL aprire la spiegazione di
tutti, il più grave per primo: in parole semplici cosa pesa o cosa manca, cosa è fermo, quando riparte da solo, e i
comandi per farlo adesso. Un avviso che si può congedare SHALL avere «Chiudi» nella sua spiegazione.

#### Scenario: tre avvisi insieme
- **GIVEN** il computer carico, il limite del piano raggiunto e una nuova build
- **THEN** in vista c'è una riga sola con «+2», e un tocco li mostra tutti e tre con i loro comandi

#### Scenario: il computer carico
- **GIVEN** il computer carico per una compilazione, con due lavori in attesa
- **WHEN** la persona tocca la riga
- **THEN** legge cosa pesa e da quanto, che due lavori aspettano, quando ripartono da soli, e può riprenderli subito

#### Scenario: una nuova versione e la chiave
- **GIVEN** l'app installata con una versione nuova pronta, o con il server che si fida di un'altra chiave
- **THEN** l'avviso è in quella riga, col suo comando nella spiegazione, e niente dell'app si sposta
