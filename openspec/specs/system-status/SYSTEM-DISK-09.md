### Requirement: SYSTEM-DISK-09 — Topics libera le cartelle di compilazione di Rust col lucchetto di Cargo in mano

Topics SHALL misurare la sola parte `debug` delle cartelle `target` di Cargo che trova accanto a
ogni `Cargo.toml` tracciato dei progetti conosciuti e dei loro worktree, in `CARGO_TARGET_DIR`, in
`build.target-dir` della configurazione di Cargo e nelle cartelle condivise che assegna ai suoi
agenti. NON SHALL scandire il disco per cercarne altre.

La voce SHALL seguire SYSTEM-DISK-08: spenta finché la persona non la accende. Una cartella SHALL
liberarsi solo quando valgono anche queste condizioni:
- porta il segno scritto da Cargo, il suo lucchetto, e in `debug` solo i nomi che Cargo scrive;
- il lucchetto di Cargo è libero, e Topics lo tiene da prima dell'ultimo controllo fino alla fine del
  comando;
- nessun programma vivo ne tiene aperto un file;
- non ci si compila da almeno le ore di quiete: 6, o quelle scelte dalla persona, da 1 a 720.
  Cambiarle SHALL essere un gesto della sola persona.

`release` e una `build-dir` configurata altrove NON SHALL essere toccate. Se manca `cargo` o il
lucchetto, o la lettura dei programmi vivi fallisce, Topics NON SHALL toccare niente e SHALL dire
perché. Ogni cartella SHALL essere giudicata da sola, e il registro SHALL contarle per esito.

Limite: un programma che legge un file di `debug` e lo richiude non lascia segni. La voce SHALL
dirlo.

#### Scenario: una build è in corso
- **GIVEN** Cargo sta compilando in una cartella `target`
- **WHEN** Topics prova a liberarla
- **THEN** la cartella resta, il registro dice «in uso» e la build finisce bene

#### Scenario: una build arriva durante la pulizia
- **GIVEN** Topics tiene il lucchetto e sta liberando `debug`
- **WHEN** parte una build nella stessa cartella
- **THEN** la build aspetta, poi riparte da zero e finisce bene

#### Scenario: la voce è in «Spazio su disco»
- **GIVEN** un progetto conosciuto con una cartella `target/debug` scritta da Cargo
- **WHEN** Topics misura lo spazio su disco
- **THEN** fra le voci SHALL esserci «Rust», con il suo peso e il comando `cargo clean --profile dev`
