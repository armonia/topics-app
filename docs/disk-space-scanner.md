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

Misuratore proprio: un file di conteggio, uno per le chiamate di sistema, uno per lo stato
su disco e uno per gli avvisi di cambiamento, con le dipendenze `libc`, `windows-sys`,
`notify` (CC0) e `roaring` (MIT o Apache-2.0). Nessuna delle due librerie risponde al punto 2, che è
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

## Dove sta la memoria

Il disco che ha mostrato il problema ha 18,5 milioni di voci, circa 2,4 milioni di cartelle.
Tenere in memoria un riassunto per cartella costava circa 0,9 KB l'una, cioè 2 GB fermi nel
server. Perciò:

- ogni giro gira in **un processo suo** (lo stesso eseguibile, `server/lib/disk-round-worker.ts`)
  e finisce con il giro: il server riceve solo gli alberi da mostrare;
- di ogni cartella il processo **scrive su disco** ciò che serve a ripartire (`disk-scan/` nella
  cartella dati), in ordine di visita. Il giro dopo legge quel file una volta sola, dall'inizio
  alla fine, accanto a quello nuovo: in memoria restano le cartelle dalla radice a quella in corso;
- dei dati condivisi già contati si tiene un insieme compresso di identificativi (roaring);
- nel server resta solo chi ascolta gli avvisi, che scrive i percorsi cambiati in un diario su
  disco. Dopo 100.000 voci il diario dice «tutto».

- Con gli avvisi: un giro legge solo ciò che è cambiato, e uno è completo dopo un riavvio,
  dopo avvisi persi e ogni sette giorni.
- Su Linux non si osserva: ogni cartella occuperebbe uno dei pochi osservatori del sistema,
  tolti agli strumenti di sviluppo. Ogni giro è completo e non scrive lo stato.

Misure del 27/12/2026 (contenitore Linux, 2.402.425 cartelle vere su tmpfs):

| | Misurato |
|---|---|
| Picco del processo del giro (compreso il runtime) | 39 MB |
| Crescita del server a riposo, a server già avviato | da 3,4 a 4,2 MB |
| Crescita del server a riposo, primo giro dopo l'avvio | da 4,8 a 5,1 MB |
| Stato su disco | 130 MB |
| Giro completo / giro che riprende tutto dallo stato | 16 s / 1 s |

Il test `native/disk/tests/memory.rs` percorre 2,4 milioni di cartelle finte e fallisce se un
giro tiene più di 20 byte a cartella (misurati: 0,34).

## Quando gira, per non pesare

Su un Mac vero i file sono circa 18 milioni, cento volte quelli della prova qui sotto. Perciò:

- da solo parte al massimo una volta al giorno (contata dall'inizio dell'ultimo giro) e mai
  col computer carico (`GET /api/machine/heat` sopra 0);
- legge a fette di due secondi, con mezzo secondo di pausa fra una e l'altra, a priorità minima;
- fra due fette aspetta se il computer si scalda, e si può fermare («Ferma la misura»,
  `POST /api/disk-space/measure/stop`). Un giro fermato tiene le cartelle del catalogo già
  finite; quella in corso si rilegge al giro dopo.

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

Su Linux (contenitore a 4 core, 26/12/2026), 172.151 file in 25.874 cartelle, 10,3 GB:

| Giro | Tempo | CPU | RAM di picco | Cartelle lette |
|---|---|---|---|---|
| completo | 0,89 s | 1,14 s | 35 MB | 25.874 |
| solo i cambiamenti, a disco fermo | 0,03 s | 0,03 s | 35 MB | 0 |

La cache del sistema era già calda o quasi: un primo giro a freddo dura di più. Su Mac ogni
file costa una chiamata in più (la parte privata): i numeri del Mac vanno misurati lì.

## Cosa il misuratore non vede

- I blocchi condivisi dai reflink di Linux.
- I cloni modificati dopo la copia, che hanno un flusso dati proprio: i blocchi ancora
  comuni sono contati in ognuno.
- In un giro che riusa i riassunti, un clone creato altrove cambia quanto di un vecchio file
  è solo suo senza nessun avviso su quel file: lo corregge il giro completo.
