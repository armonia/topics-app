# Verifica: il pavimento di disco legge la stessa cartella del dispatcher

## Perché
- La Verifica misurava il disco libero nella home, il dispatcher nella cartella delle worktree (un altro volume): la card «resources» restava rossa con la coda libera.

## Cosa cambia
- Il controllo del pavimento di disco usa la cartella delle worktree, come il dispatcher (requisito SYSTEM-DISK-01, già in vigore).

## Fuori
- Nessun cambio di soglie né di spec: è un allineamento di dove si misura.
