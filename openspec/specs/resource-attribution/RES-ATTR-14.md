### Requirement: RES-ATTR-14 — Il peso vivo di una card dice quanto legge e scrive sul disco, anche sul Mac

Per ogni processo di una card il server SHALL leggere i byte letti e scritti sul disco da quando
è partito: su Linux da `/proc/<pid>/io`, su macOS da `proc_pid_rusage`. Dalla differenza fra due
letture SHALL ricavare la velocità della card, ora e al picco, in `GET /api/usage/live-weights`.
Dove il sistema non lo dice il valore SHALL essere nullo, mai zero.

#### Scenario: un processo che scrive
- **GIVEN** un processo già letto una volta
- **WHEN** scrive 4 MB e li porta sul disco
- **THEN** la lettura dopo SHALL contare almeno 4 MB in più
