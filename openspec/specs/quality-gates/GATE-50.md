### Requirement: GATE-50 — Il server delle prove si compila una volta per versione del codice Rust

Il 02/01/2027 undici job di un gruppo della coda compilavano ognuno lo stesso server, 13-18 minuti l'uno, prima di
cominciare le prove: la voce di cache che dovevano leggere non veniva mai trovata, e 35 delle ultime 60 unioni non
toccavano il Rust. `.github/actions/build-test-server` SHALL prendere da main il programma gia' compilato, sotto una
chiave fatta di tutto cio' che ci entra (`scripts/ci-test-server-key.sh`: file tracciati, versione di Rust, macchina), e
compilare solo se manca. Lo SHALL tenere solo `.github/workflows/ci-cache-warm.yml`, a ogni push su main, come artefatto:
i 10 GB delle cache sono pieni e una voce vi e' stata sfrattata dopo 21 minuti. SHALL accettare solo l'artefatto di un
giro di main, o dello stesso ramo, di questo repository: mai quello di un fork.

#### Scenario: un gruppo che non tocca il Rust
- **GIVEN** il programma di quell'albero scritto su main
- **WHEN** parte un job che avvia il server delle prove
- **THEN** SHALL scaricarlo e non compilare niente

#### Scenario: cambia un file che entra nel programma
- **GIVEN** una modifica sotto una delle cartelle della chiave, migrazioni comprese
- **THEN** la chiave SHALL cambiare e il job SHALL compilare il server di quell'albero

#### Scenario: un file incluso da fuori
- **GIVEN** un `include_str!` o uno script di build che legge un file fuori dalle cartelle della chiave
- **WHEN** il server viene compilato
- **THEN** il job SHALL diventare rosso e dire quale file, perche' con quella chiave si proverebbe un server vecchio
