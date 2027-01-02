# Il misuratore dello spazio su disco: cosa si è riusato e cosa no

Riguarda `SYSTEM-DISK-11` (`native/disk`). La richiesta era di riusare una libreria
esistente se regge i cloni APFS e Windows, e di scrivere un misuratore solo se non ce
n'è una. Controllo del 26/12/2026, sui pacchetti pubblicati.

## Cosa serve

1. Contare una volta sola i dati condivisi (cloni APFS, collegamenti fisici).
2. Dire, per ogni cartella, **quanto si libera togliendola**. Su APFS vuol dire leggere
   la parte privata di ogni file (`ATTR_CMNEXT_PRIVATESIZE`).
3. Windows, senza aprire i file.
4. Una libreria chiamabile dal modulo nativo, a priorità minima.

## Le alternative

| Strumento | Libreria | Cloni APFS | Quanto si libera | Windows |
|---|---|---|---|---|
| `dua-core` 7.1.0 (MIT, la libreria di `dua-cli`) | sì | espone l'identità del clone; il conteggio unico sta in `dua-cli` 3.2.0 ed è `pub(crate)` | **no**: non legge la parte privata | sì |
| `dust` 1.2.8 (Apache-2.0) | **no**: solo il binario | nel pacchetto pubblicato non c'è; il README di `master` documenta `--shared-blocks` | no | sì |
| `gdu`, `ncdu` | no (Go, C) | no | no | parziale |
| WizTree, DaisyDisk | no (chiusi) | | | una sola piattaforma ciascuno |

`dua-lib`, il nome della cartella nel repository di dua, su crates.io si chiama `dua-core`.
La riga di `gdu`, `ncdu`, WizTree e DaisyDisk non è stata ricontrollata sui sorgenti.
Mole è GPL-3.0 e non si incorpora (Topics è MIT).

## La scelta

Misuratore proprio: un file di conteggio, uno per le chiamate di sistema e uno per gli
avvisi di cambiamento, con le dipendenze `libc`, `windows-sys` e `notify` (CC0). Nessuna delle due librerie risponde al punto 2, che è
il peso che la schermata mostra accanto a ogni voce.

`dua-core` resta l'alternativa per il solo **attraversamento**: porterebbe la lettura a
blocchi di macOS, più veloce, e lascerebbe a noi il conteggio e la parte privata, cioè una
seconda chiamata per file come oggi. Vale la pena riprenderla se un giro completo su Mac
risulta troppo lento.

## Il giro che rilegge solo ciò che è cambiato

La data di modifica di una cartella non basta: un file che cresce (un registro, una base
di dati) non la cambia, ed è proprio la crescita che si cerca. Servono gli avvisi del
sistema: FSEvents su macOS, `ReadDirectoryChangesW` su Windows. `notify` 9 li porta
entrambi e dice quando ne ha persi (la 8 su Windows li perdeva in silenzio).

- Con gli avvisi: un giro legge solo ciò che è cambiato, e uno è completo dopo un riavvio,
  dopo avvisi persi e ogni sette giorni.
- Su Linux non si osserva: ogni cartella occuperebbe uno dei pochi osservatori del sistema,
  tolti agli strumenti di sviluppo. Ogni giro è completo.

## La memoria: il giro è un processo a parte

Un disco vero ha milioni di cartelle (2,4 milioni nel caso che ha deciso il disegno, circa
2 GB se il riassunto di ognuna restava nel server). Perciò:

- il giro gira in un **processo a parte** (`server/lib/disk-round-child.ts`; nel binario
  compilato è lo stesso eseguibile con `--disk-round`) e finisce con il giro;
- il processo non tiene nessuna cartella: percorre l'albero in profondità e scrive quello che
  trova in un file di stato per radice (`disk-round/`, `native/disk/src/state.rs`). Il giro dopo
  legge quel file insieme all'albero, nello stesso ordine, e apre solo le cartelle segnate;
- il server tiene solo l'**osservatore**: di ogni cambiamento l'impronta di 8 byte del percorso,
  al massimo 100.000, oltre le quali si rilegge tutto. Le passa al processo in un file e le
  dimentica solo se il giro è arrivato in fondo;
- i dati già contati (su Windows ogni file) stanno in bitmap compresse (`roaring`), circa
  2,5 byte a file;
- il server scrive la mappa a pezzi e al massimo ogni 30 secondi: riscriverla intera dopo ogni
  radice faceva crescere il server di oltre 100 MB.

`native/disk/tests/memory.rs` conta la memoria con un allocatore proprio e fallisce se cresce
di più di 10 byte a cartella, di 8 byte a file ricordato, o se gli avvisi superano 2,5 MB.

Il file di stato pesa circa 50 byte a cartella (114 MB per 2,4 milioni). Su Windows ci sta
anche ogni file, perché l'elenco non dice quanti nomi ha: con milioni di file sono centinaia
di MB.

## Quando gira, per non pesare

Su un Mac vero i file sono circa 18 milioni, cento volte quelli della prova qui sotto. Perciò:

- da solo parte al massimo una volta al giorno (contata dall'inizio dell'ultimo giro) e mai
  col computer carico (`GET /api/machine/heat` sopra 0);
- legge a fette di due secondi, con mezzo secondo di pausa fra una e l'altra, a priorità minima (su Windows solo il disco: a CPU piena, con la modalità di
  sottofondo, 2.000 cartelle prendevano 76 s invece di 0,5);
- fra due fette aspetta se il computer si scalda, e si può fermare («Ferma la misura»,
  `POST /api/disk-space/map/stop`). Un giro fermato tiene le cartelle già lette.

## I dischi

Su macOS si leggono da `df -kP`, che non aspetta nessun disco; `diskutil info` dice il
contenitore APFS, e un contenitore è un disco solo (sistema, dati e Recovery ne condividono lo
spazio). Altrove `statfs` è asincrono e ha un tetto di tempo: un disco di rete fermo tiene
l'ultima lettura e non ferma il server. In `/System/Volumes` non si entra mai: ci si rivede
tutto il disco una seconda volta.

Per misurare tempo, CPU e RAM di un giro completo e di uno successivo:

```sh
cargo run --release --manifest-path native/disk/Cargo.toml --example round -- <cartella>...
```

Su Linux (contenitore a 4 core, 27/12/2026), un albero finto di 2.400.241 cartelle e circa
300.000 file, con il servizio del server e il processo del giro veri:

| | Valore |
|---|---|
| processo del giro, RAM di picco (runtime compreso) | 42-51 MB |
| server, crescita durante un giro | 14-17 MB (25 MB il primo) |
| server, crescita a riposo dopo un giro | da -0,8 a 3,2 MB (22 MB il primo, che carica la mappa) |
| giro completo | circa 28 s |
| giro che riusa lo stato, nessun cambiamento | 6 s |

La cache del sistema era calda: un primo giro a freddo dura di più. Su Mac ogni file costa una
chiamata in più (la parte privata): tempi e memoria del Mac vanno misurati lì.

## Giri interi sui computer veri (31/12/2026)

Server Rust, dischi interi, non solo una cartella di prova.

| | PC Windows, scarico | PC Windows, 20 processi a CPU piena | Mac, al lavoro (carico 17-50) |
|---|---|---|---|
| macchina | 20 core, 34 GB | la stessa | 12 core, 34 GB |
| disco: usato / nelle voci | C: 879 / 390 GB | 879 / 364 GB | 978 / 663 GB |
| durata | 163 s (il successivo 7 s) | non finito in 2 h: 28 voci su 29 | circa 2 h 40, con riavvii del server |
| CPU del processo del giro | 61 s | non misurata | almeno 80 s (campionata per la prima mezz'ora) |
| RAM di picco del processo del giro | 54 MB | non misurata | 13 MB |
| stato su disco / mappa | 62,5 / 0,6 MB | non misurati | 173 / 3 MB |
| non misurato | 489 GB (56%) | (giro non finito) | 315 GB (32%) |
| `overcountBytes` | 0 | (giro non finito) | 0 |

Usi più non misurato fanno sempre l'usato: il non misurato è la differenza, quindi lo scarto è
zero per costruzione. Il numero che dice quanto la mappa spiega è il «non misurato»: è ciò che
sta fuori dalle cartelle del catalogo o che il sistema non lascia leggere. Il Mac scarico non è
stato misurato. Su un PC pieno il giro va avanti ma è lento; la schermata dice quante cartelle
ha letto.

## Cosa il misuratore non vede

- I blocchi condivisi dai reflink di Linux.
- I cloni modificati dopo la copia, che hanno un flusso dati proprio: i blocchi ancora
  comuni sono contati in ognuno.
- In un giro che riusa i riassunti, un clone creato altrove cambia quanto di un vecchio file
  è solo suo senza nessun avviso su quel file: lo corregge il giro completo.

## Il server Rust

La mappa, le sue rotte e `disk_usage` ci sono anche nel server Rust
(`native/server-fleet/src/nodes/disk_map/`). Scrive gli stessi file di Bun in cartella
dati; il giro è lo stesso eseguibile con `--disk-round`.
