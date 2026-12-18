# Il worktree di una sessione finita si toglie senza aspettare i 7 giorni

## Perché
Con circa 35 worktree nuovi al giorno di sotto-agenti, revisori e chat, la pulizia notturna dei 7 giorni porta a regime circa 100 GB di worktree, e sotto i 30 GB liberi la board non ne crea più.

## Cosa cambia
- Un giro asincrono ogni 30 minuti (`server/services/worktree-session-reap.ts`) guarda solo le sessioni che non si possono più riprendere: sotto-agente fermato, perso o ritirato da oltre 24 ore.
- Toglie il worktree solo se tutte le condizioni reggono: nessuna modifica non salvata, nessun commit fuori da origin o da main, nessun processo vivo dentro (lsof rifatto subito prima), nessuna card aperta o in backlog, nessun altro proprietario vivo per prefisso, cartella dentro la radice dei worktree, mai il checkout principale. Il ramo resta.
- Prima della rimozione ferma i processi con cwd dentro il worktree; quelli fuori restano.
- I worktree legati a una chat restano, così una chat riaperta non riparte nel checkout principale.
- Spento con `TOPICS_WORKTREE_IDLE_SWEEP=off` o con il file disabled, come il giro dei 7 giorni.

## Barra
`bun test server/services/worktree-session-reap.test.ts`: pulito e pubblicato lascia 0 worktree; modifiche, commit solo locale o processo vivo lo tengono; 23 h tiene, 25 h toglie. Requisito: WORKTREE-20.
