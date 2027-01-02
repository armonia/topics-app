### Requirement: BUNDLE-TOAST-03 — Un pezzo dell'app perso per colpa della rete si riprende da solo

Ogni pezzo dell'app caricato a richiesta SHALL passare da una porta sola, montata nella build attorno a ogni `import()`:
nessuna parte va iscritta a mano, e una scritta domani ce l'ha già. La build SHALL fermarsi se la porta non si aggancia,
e `check:lazy-parts` SHALL essere rosso su un pezzo caricato in un modo che la build non vede.

Quando un pezzo dell'app (un pannello, la chat, una finestra, un menu, un avviso) non arriva perché la rete è cambiata,
è caduta o il server riparte, l'app SHALL chiederlo di nuovo da sola: subito, poi con attese crescenti per circa 16
secondi, e subito quando il browser dice che la rete è tornata. Nel frattempo SHALL restare lo stato di caricamento
che c'è già, senza pagina d'errore e senza avviso di ricarica; dopo 4 secondi di tentativi SHALL dire «Ci mette più del
solito: riprovo da solo», perché un pannello vuoto e muto per 16 secondi sembra rotto. La pagina NON SHALL ricaricarsi da sola.

La causa SHALL essere decisa chiedendo al server quel pezzo, non dal testo dell'errore, che è lo stesso: se il pezzo
non esiste più è una versione vecchia, e l'avviso di BUNDLE-TOAST-02 SHALL uscire subito, senza attese.

Un browser ricorda per tutta la vita del documento ogni file che non è arrivato, anche quelli condivisi da più pezzi:
il nuovo tentativo SHALL riportare anche loro, e nessun modulo SHALL girare in due copie.

Se la rete non torna, il pannello SHALL dire «Connessione assente» con «Riprova», che chiede quel pezzo senza
ricaricare la finestra. L'errore tecnico del browser NON SHALL stare in vista: lo porta il pulsante «Copia i dettagli». A rete tornata SHALL riprendersi anche
senza premere: quando lo dice il browser, quando un altro pezzo arriva e quando si riapre il collegamento col server,
l'unico segno se a cadere sono stati il server o il modem col Wi-Fi acceso.

#### Scenario: la rete cambia mentre la chat si carica
- **GIVEN** i primi tre caricamenti del pezzo della chat interrotti, col server che risponde
- **THEN** la chat SHALL aprirsi, senza che una pagina d'errore o un avviso sia mai comparso

#### Scenario: la rete cade su tutti i pezzi insieme
- **GIVEN** ogni pezzo caricato all'apertura interrotto una volta
- **THEN** la barra laterale e la chat SHALL aprirsi, senza pagina d'errore

#### Scenario: la rete cade mentre si apre una finestra
- **GIVEN** la prima richiesta di «Elimina per sempre» interrotta, col server che risponde
- **WHEN** si preme la voce del menu
- **THEN** la finestra SHALL aprirsi, senza pagina d'errore e senza avviso di una versione nuova

#### Scenario: rete assente, poi torna
- **GIVEN** la rete assente oltre l'ultimo tentativo
- **THEN** SHALL comparire «Connessione assente», non «Nuova versione disponibile»
- **WHEN** la rete torna e si preme «Riprova»
- **THEN** la chat SHALL aprirsi nello stesso documento

#### Scenario: un pannello o una finestra aperti per la prima volta a rete assente
- **GIVEN** la rete assente oltre l'ultimo tentativo, su una parte mai aperta prima
- **THEN** SHALL comparire «Connessione assente», senza parlare di una versione nuova
- **WHEN** la rete torna
- **THEN** la parte SHALL aprirsi senza premere niente e senza ricaricare

#### Scenario: cade il server, col Wi-Fi acceso
- **GIVEN** «Connessione assente» per un server che non risponde, senza che il browser sia mai andato fuori rete
- **WHEN** il collegamento col server si riapre
- **THEN** la chat SHALL aprirsi senza premere niente

#### Scenario: il pezzo non esiste più
- **GIVEN** il pezzo della chat, o di una finestra, che risponde 404
- **THEN** «Nuova versione disponibile» SHALL uscire subito
