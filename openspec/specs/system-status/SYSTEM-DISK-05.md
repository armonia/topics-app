### Requirement: SYSTEM-DISK-05 — Il guardiano del disco del nodo toglie i log diagnostici dei runner e unisce i file uguali fra i runner

Il guardiano del disco del nodo SHALL togliere dalle cartelle `_diag` dei runner GitHub
i file più vecchi di 3 giorni, perché il runner non li pota da solo, e NON SHALL toccare
i file più recenti né il log del listener in corso. Una volta al giorno SHALL unire in
inode condivisi i file uguali di almeno 1 MB fra i browser Playwright, le `externals`, le
toolchain Rust e le `_work/_tool` dei runner; gli inode condivisi SHALL restare di root e
in sola lettura per i runner. NON SHALL unire file sotto 1 MB né file con contenuto
diverso. Dai `/tmp` privati delle unità dei runner SHALL togliere solo le voci in cui, voce
stessa compresa, nulla è stato scritto o creato da 6 ore, rilette subito prima di toglierle,
e alla fine di ogni job di topics-app il runner SHALL svuotare il proprio. Una cache di un
gestore di pacchetti SHALL uscire intera, e solo a proprietario fermo, oppure restare: NON
SHALL perdere file singoli, perché un pacchetto monco viene installato senza errore. Con
`NODE_DISK_DRY=1` NON SHALL cancellare né unire nulla.

Una misura mancante SHALL voler dire non cancellare: se `ps`, `pgrep`, `find`, `du` o la lettura
del cgroup falliscono, ciò che dipende da quella misura resta. Proprietario fermo e runner senza
job SHALL essere riletti dopo la misura della dimensione, subito prima della rimozione. Un `/tmp`
privato SHALL essere saltato se nel cgroup della sua unità c'è `Runner.Worker`, se il cgroup non
si legge o non elenca processi; una voce tenuta da un processo dell'unità (cwd, eseguibile o file
aperto) SHALL restare. Il guardiano SHALL entrare solo in cartelle di root e mai in un collegamento.

#### Scenario: un job scrive mentre il guardiano pulisce
- **GIVEN** un `/tmp` privato con una voce ferma, una creata dopo la prima lettura, una ferma
  riscritta prima della rimozione e una appena estratta con date vecchie
- **THEN** SHALL uscire solo la voce ferma

#### Scenario: temporanei dei job e cache di un utente occupato
- **GIVEN** un `/tmp` privato con una cartella ferma da 7 ore e una appena scritta, e le cache
  di un utente con processi vivi con file non letti da 5 giorni
- **THEN** SHALL uscire solo la cartella ferma, e le cache restano intere

#### Scenario: log diagnostici dei runner fermi
- **GIVEN** una cartella `_diag` con un log di 5 giorni, uno di un'ora e il log del listener in corso
- **THEN** SHALL uscire solo il log di 5 giorni

#### Scenario: file uguali fra i runner
- **GIVEN** due runner con lo stesso binario da 2 MB, un file diverso da 2 MB e due copie uguali da 10 KB
- **THEN** SHALL essere unito il binario uguale una volta al giorno in un inode di root a sola lettura, e il file diverso e le copie da 10 KB restano separati

#### Scenario: un job gira nell'unità, o il suo cgroup non si legge
- **GIVEN** un `/tmp` privato con voci ferme da più di 6 ore
- **WHEN** nel cgroup c'è `Runner.Worker`, anche partito dopo la prima lettura, oppure il cgroup non si legge o è vuoto
- **THEN** NON SHALL uscire nessuna voce

#### Scenario: un nome di cartella fatto da un utente
- **GIVEN** un `systemd-private-*runner@*` non di root, o con `tmp` che è un collegamento
- **THEN** il guardiano NON SHALL entrarci

#### Scenario: la misura fallisce o lo stato cambia mentre si misura
- **GIVEN** `ps`, `pgrep`, `find` o `du` che falliscono, oppure un job che parte durante la misura
- **THEN** cache, checkout, `_temp` e anteprime interessati SHALL restare
