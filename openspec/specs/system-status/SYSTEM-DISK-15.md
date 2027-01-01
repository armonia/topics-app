### Requirement: SYSTEM-DISK-15 — Il guardiano del nodo toglie anche le compilazioni ferme lasciate da root

Gli agenti lavorano sul nodo anche come root, e le loro compilazioni finiscono sotto la sua casa o in `/tmp`, dove il
guardiano non guardava: una sola chat ha lasciato 33 GB in un'ora, e ogni giro finiva rosso senza niente da togliere.

Il guardiano SHALL togliere anche lì ogni `target` di Cargo senza scritture da 24 ore, e sotto soglia da 3 ore. Vale solo
per le cartelle che Cargo stesso ha marcato come sue e che la compilazione dopo riscrive. NON SHALL toccare `.cargo`,
`.rustup`, `node_modules`, né una compilazione col suo checkout usato da un processo. Un processo in una cartella comune
(`.cache`, `/tmp`, la casa di root) NON SHALL bastare a trattenere le compilazioni degli altri.

#### Scenario: una compilazione di root ferma
- **GIVEN** un `target` di Cargo in `/root/.cache` senza scritture da 25 ore, e un altro programma che lavora in `/root/.cache`
- **WHEN** gira il guardiano
- **THEN** il `target` SHALL uscire

#### Scenario: il disco è sotto soglia
- **GIVEN** il disco sotto soglia e due compilazioni di root, una ferma da 4 ore e una da 2
- **THEN** SHALL uscire la prima e restare la seconda

#### Scenario: ciò che nessuno riscrive
- **GIVEN** il registro di Cargo in `/root/.cargo`, che porta lo stesso marchio
- **THEN** SHALL restare
