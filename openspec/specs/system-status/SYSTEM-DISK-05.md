### Requirement: SYSTEM-DISK-05 — Il guardiano del disco del nodo toglie i log diagnostici dei runner e unisce i file uguali fra i runner

Il guardiano del disco del nodo SHALL togliere dalle cartelle `_diag` dei runner GitHub
i file più vecchi di 3 giorni, perché il runner non li pota da solo, e NON SHALL toccare
i file più recenti né il log del listener in corso. Una volta al giorno SHALL unire in
inode condivisi i file uguali di almeno 1 MB fra i browser Playwright, le `externals`, le
toolchain Rust e le `_work/_tool` dei runner; gli inode condivisi SHALL restare di root e
in sola lettura per i runner. NON SHALL unire file sotto 1 MB né file con contenuto
diverso. Dai `/tmp` privati delle unità dei runner SHALL togliere solo le voci in cui, voce
stessa compresa, nulla è stato scritto o creato da 6 ore, rilette subito prima di toglierle,
e alla fine di ogni job di topics-app il runner SHALL svuotare il proprio. Delle cache di un
utente sempre occupato SHALL togliere solo i file non letti da 2 giorni, e solo dalle cache
che riscaricano un file mancante (npm, store di pnpm, pip): le cache di bun e di uv NON SHALL
perdere file singoli, perché un pacchetto monco viene installato senza errore. Con
`NODE_DISK_DRY=1` NON SHALL cancellare né unire nulla.

#### Scenario: un job scrive mentre il guardiano pulisce
- **GIVEN** un `/tmp` privato con una voce ferma, una creata dopo la prima lettura, una ferma
  riscritta prima della rimozione e una appena estratta con date vecchie
- **THEN** SHALL uscire solo la voce ferma

#### Scenario: temporanei dei job e cache di un utente occupato
- **GIVEN** un `/tmp` privato con una cartella ferma da 7 ore e una appena scritta, e una cache
  di un utente con processi vivi con un file letto 5 giorni fa e uno di oggi
- **THEN** SHALL uscire solo la cartella ferma e il file non letto

#### Scenario: log diagnostici dei runner fermi
- **GIVEN** una cartella `_diag` con un log di 5 giorni, uno di un'ora e il log del listener in corso
- **THEN** SHALL uscire solo il log di 5 giorni

#### Scenario: file uguali fra i runner
- **GIVEN** due runner con lo stesso binario da 2 MB, un file diverso da 2 MB e due copie uguali da 10 KB
- **THEN** SHALL essere unito il binario uguale una volta al giorno in un inode di root a sola lettura, e il file diverso e le copie da 10 KB restano separati
