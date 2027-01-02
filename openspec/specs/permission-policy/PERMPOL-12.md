### Requirement: PERMPOL-12 - In un turno nativo automatico su Windows non partono cmd, PowerShell e wsl

In un turno nativo nessuno viene interpellato, e la guardia legge solo Bash. Su Windows, a ogni livello tranne `yolo`, la guardia dei turni nativi SHALL quindi rifiutare una riga che può avviare `cmd`, `powershell`, `pwsh` o `wsl`, comunque siano scritti (con `.exe`, con un percorso, in maiuscolo, da `$COMSPEC`) e ovunque stiano: da soli, dietro un altro comando, dentro `sh -c`, in una pipe. Il rifiuto SHALL dire perché e che cosa fare: scrivere il comando per Bash, o chiedere alla persona. Un nome che è solo testo, per un comando che legge e non esegue, SHALL passare. Gli altri nomi che la guardia conosce SHALL essere letti come li avvia Windows (`RM` e `rm.exe` sono `rm`), e `format` di un disco e `diskpart` SHALL valere come `mkfs`. In `yolo`, su Mac e su Linux la regola NON SHALL cambiare niente.

Su Windows la cancellazione delle copie di ripristino (`vssadmin delete shadows`, `wmic shadowcopy delete`) e `wsl --unregister` SHALL essere rifiutate a ogni livello, `yolo` compreso, nei turni nativi e nelle richieste di permesso. Su ogni sistema una riga che Bash non saprebbe leggere fino in fondo SHALL essere rifiutata, mai presa per innocua.

#### Scenario: una cancellazione passata a cmd
- **GIVEN** un turno nativo in automatico su Windows
- **WHEN** l'agente lancia `cmd //c` con dentro la cancellazione di una cartella
- **THEN** il comando non parte e l'agente legge che cosa fare al suo posto

#### Scenario: lo stesso in yolo
- **GIVEN** lo stesso turno in `yolo`
- **THEN** il comando parte

**Limite noto.** Come sul Mac, la regola legge la riga e non ciò che un programma farà: restano fuori `robocopy /MIR`, uno script (`.bat`, `.sh`) avviato per nome, le cancellazioni scritte in Python o Node, un nome composto a pezzi nel codice e una copia di `cmd.exe` con un altro nome.

> Tests: `native/turn-host/src/windows_shells.rs`, `native/turn-host/src/guards.rs`, `native/turn-host/src/guard_parity.rs`, `native/server-native-agent/tests/guard_windows.rs`
