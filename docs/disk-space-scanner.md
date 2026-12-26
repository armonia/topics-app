# Il misuratore dello spazio su disco: cosa si è riusato e cosa no

Riguarda `SYSTEM-DISK-10` (`native/disk`). La richiesta era di riusare una libreria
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

Misuratore proprio: un file di conteggio e uno per le chiamate di sistema, con le sole
dipendenze `libc` e `windows-sys`. Nessuna delle due librerie risponde al punto 2, che è
il peso che la schermata mostra accanto a ogni voce.

`dua-core` resta l'alternativa per il solo **attraversamento**: porterebbe la lettura a
blocchi di macOS, più veloce, e lascerebbe a noi il conteggio e la parte privata, cioè una
seconda chiamata per file come oggi. Vale la pena riprenderla se un giro completo su Mac
risulta troppo lento.

## Cosa il misuratore non vede

- I blocchi condivisi dai reflink di Linux.
- I cloni modificati dopo la copia, che hanno un flusso dati proprio: i blocchi ancora
  comuni sono contati in ognuno.
