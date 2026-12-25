### Requirement: SYSTEM-DISK-08 — Topics libera una voce di spazio solo se la persona l'ha scelta, si rigenera e non è in uso

Finché la persona non sceglie, Topics SHALL misurare e mostrare senza togliere niente. La
persona SHALL poter liberare una voce subito, o accenderla perché si liberi da sola: entro pochi
minuti la prima volta, poi una volta al giorno. Una scelta illeggibile SHALL valere come spenta;
una che non si riesce a scrivere SHALL essere rifiutata.

Accendere una voce e liberarla subito SHALL essere gesti della sola persona, con la stessa verifica
delle altre azioni riservate (`isVerifiedPerson`): il segno dell'interfaccia da solo NON SHALL
bastare quando una chiave è registrata, né su macOS prima di registrarla. Le altre richieste SHALL
ricevere 403 `person_only` e non cambiare niente. Spegnere, leggere e misurare SHALL restare
aperti: non tolgono niente.

Una voce SHALL liberarsi solo quando valgono tutte queste condizioni, altrimenti SHALL essere solo
mostrata, col motivo:
- la cartella misurata, quella controllata e quella che il comando svuota sono la stessa, risolta
  dai collegamenti, e il comando la riceve;
- il comando non toglie niente fuori da quella cartella;
- la cartella contiene solo nomi di quella cache, nessun collegamento, ed è scritta solo da questo
  utente;
- nessuno la usa, letto su tutta la cartella subito prima. Una lettura fallita, interrotta o a cui
  manca un nostro processo SHALL valere come in uso.

Le cache da cui i programmi girano (npx, bun, uv, pnpm) SHALL essere solo mostrate: un programma
può viverci senza lasciare segni. Un programma avviato con npm o Go da più di un'ora NON SHALL
contare come installazione in corso.

Uno strumento installato SHALL restare in elenco anche con la cache vuota o assente, con peso zero e
il suo interruttore. SHALL uscire dall'elenco solo se non è installato.
Una cache che non si può leggere, o su un disco non collegato, SHALL risultare non misurata, mai zero.

Uno strumento installato che non risponde SHALL restare in elenco come non misurato ed essere
richiesto dopo un'ora. Non SHALL valere come non installato.

Ogni giro SHALL lasciare una riga con la voce, quanto ha liberato e perché è rimasta. Lo spazio
liberato SHALL essere il peso prima meno quello dopo, e «non misurato» se una delle due letture
manca. Un disco pieno NON SHALL impedire di liberare.

#### Scenario: prima installazione
- **GIVEN** nessuna scelta salvata
- **THEN** nessun comando di pulizia SHALL partire, per quanto a lungo il server giri

#### Scenario: accendi, libera, spegni
- **GIVEN** una voce accesa e appena liberata, la cui cartella non esiste più
- **THEN** SHALL restare in elenco con zero, accesa, e SHALL potersi spegnere

#### Scenario: un agente prova ad accendere o a liberare
- **GIVEN** una richiesta col token di un agente, anche vestita da interfaccia
- **THEN** la risposta SHALL essere 403, la voce SHALL restare spenta e nessun comando SHALL partire

#### Scenario: finta interfaccia
- **GIVEN** una richiesta col segno dell'interfaccia e senza firma, con una chiave registrata o su macOS senza chiave
- **THEN** la risposta SHALL essere 403

#### Scenario: un programma di npx ha cambiato nome al suo processo
- **GIVEN** un programma avviato dalla cache di npx che non si riconosce fra i processi
- **THEN** la sua cartella SHALL restare

#### Scenario: la cache punta a un progetto
- **GIVEN** la variabile di uno strumento che indica la cartella di un progetto
- **THEN** la voce SHALL essere solo mostrata e nessun file del progetto SHALL sparire

#### Scenario: un programma avviato con npx gira da giorni
- **GIVEN** un `npm exec` partito tre giorni fa e nessuna installazione in corso
- **THEN** la cache di npm SHALL potersi liberare

#### Scenario: non si sa chi la usa
- **GIVEN** la lettura dei processi che fallisce
- **THEN** la voce SHALL restare, col motivo

#### Scenario: voce in uso
- **GIVEN** una voce accesa trovata in uso
- **THEN** SHALL essere riprovata dopo un'ora, non il giorno dopo
