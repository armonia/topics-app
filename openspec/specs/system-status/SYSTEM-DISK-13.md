### Requirement: SYSTEM-DISK-13 — Sotto 12 GB liberi il guardiano del nodo svuota le cache cargo condivise senza aspettare

Con meno di 12 GB liberi il guardiano del disco del nodo SHALL svuotare ogni cartella cargo condivisa,
anche se scritta un minuto prima, quando il suo proprietario non ha `cargo` né `rustc` in corso e
nessun processo ne tiene aperto un file: SHALL chiederlo prima di misurare la cartella e di nuovo
subito prima di cancellare. SHALL tenere il lucchetto di Cargo (`.cargo-lock`) finché
toglie, lasciare al loro posto lucchetti e `CACHEDIR.TAG`, e scrivere nel registro i GB tolti. Una
misura che non riesce SHALL valere come «in uso». Con `NODE_DISK_DRY=1` NON SHALL cancellare.

Il guardiano SHALL vedere anche i `target` di Cargo di un checkout dentro una copia di lavoro
(`w/<copia>/repo/native/<programma>/target`), NON SHALL toccare quelli di una copia col giro vivo, e
SHALL scrivere nel registro perché un `target` sopra il tetto resta.

#### Scenario: la cache si riempie mentre le card compilano
- **GIVEN** 5 GB liberi e una cartella condivisa scritta un minuto prima, senza processi
- **WHEN** gira il guardiano
- **THEN** la cartella viene svuotata

#### Scenario: la cartella è in uso, o il disco ha spazio
- **GIVEN** un file aperto dentro, oppure un `cargo` vivo, oppure il lucchetto preso, oppure 13 GB liberi
- **THEN** la cartella SHALL restare

#### Scenario: un cargo parte durante la misura
- **GIVEN** una cartella libera quando il guardiano comincia a misurarla
- **WHEN** un `cargo` del suo proprietario parte prima che la misura finisca
- **THEN** nessun file SHALL essere tolto
