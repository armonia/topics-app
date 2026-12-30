### Requirement: SYSTEM-DISK-12 — Più crate si provano con una sola cartella di compilazione

`bun run test:crates <crate...>` SHALL lanciare `cargo test` sui crate di `native/` richiesti con
un'unica cartella di compilazione della copia, continuare dopo un crate rosso ed uscire non zero.
Per le prove che avviano il turn host SHALL compilarlo lì e indicarlo con `TOPICS_TURN_HOST_BIN`.
Con `--drop-target-below <GB>` SHALL togliere quella cartella a fine lavoro solo se il disco che la
ospita ha meno spazio libero di così.

#### Scenario: disco sotto la soglia
- **GIVEN** un disco con meno spazio libero della soglia chiesta
- **WHEN** le prove dei crate sono finite
- **THEN** la cartella di compilazione non c'è più e i sorgenti restano
