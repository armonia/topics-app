### Requirement: SYSTEM-DISK-05 — Il guardiano del disco del nodo toglie i log diagnostici dei runner e unisce i file uguali fra i runner

Il guardiano del disco del nodo SHALL togliere dalle cartelle `_diag` dei runner GitHub
i file più vecchi di 3 giorni, perché il runner non li pota da solo, e NON SHALL toccare
i file più recenti né il log del listener in corso. Una volta al giorno SHALL unire in
inode condivisi i file uguali di almeno 1 MB fra i browser Playwright, le `externals`, le
toolchain Rust e le `_work/_tool` dei runner; gli inode condivisi SHALL restare di root e
in sola lettura per i runner. NON SHALL unire file sotto 1 MB né file con contenuto
diverso. Con `NODE_DISK_DRY=1` NON SHALL cancellare né unire nulla.

#### Scenario: log diagnostici dei runner fermi
- **GIVEN** una cartella `_diag` con un log di 5 giorni, uno di un'ora e il log del listener in corso
- **THEN** SHALL uscire solo il log di 5 giorni

#### Scenario: file uguali fra i runner
- **GIVEN** due runner con lo stesso binario da 2 MB, un file diverso da 2 MB e due copie uguali da 10 KB
- **THEN** SHALL essere unito il binario uguale una volta al giorno in un inode di root a sola lettura, e il file diverso e le copie da 10 KB restano separati
