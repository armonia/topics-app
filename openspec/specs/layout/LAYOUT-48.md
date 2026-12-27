### Requirement: LAYOUT-48 — La freccia di ciò che si apre sotto la sua riga sta a sinistra

In tutta l'app un elemento che apre il proprio contenuto sotto di sé (o sopra, per una striscia in fondo) SHALL
avere la freccia per prima, a sinistra del testo: verso destra da chiuso, verso il basso da aperto. SHALL essere un
componente solo (`FoldArrow`), con una misura sola. La freccia in giù a destra SHALL restare solo alle tendine,
che aprono un elenco sopra la pagina e non spostano niente. Dove una riga densa non ha posto per una colonna in
più, col mouse la sua icona SHALL diventare la freccia al passaggio e col fuoco; col dito le due SHALL vedersi
insieme.

La freccia NON SHALL portare uno stato: né un colore né un numero. In cima all'albero una riga che non si apre NON
SHALL riservarle spazio (LAYOUT-26); sotto un genitore il nome SHALL stare sulla colonna dei nomi dei fratelli.

#### Scenario: progetto e chat con figli
- **GIVEN** un progetto aperto con una chat che ha sotto-agenti e una che non ne ha
- **THEN** la freccia del progetto e quella della chat stanno nella stessa colonna, prima dei nomi, larghe uguali

#### Scenario: una riga di strumento in chat
- **GIVEN** la riga di un comando eseguito, col mouse lontano
- **THEN** si vede la sua icona e nessuno spazio vuoto; col mouse sopra, al suo posto c'è la freccia
