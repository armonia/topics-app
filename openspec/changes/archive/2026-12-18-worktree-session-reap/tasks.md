# Tracce
- [x] 1.1 Giro asincrono ogni 30 minuti sulle sessioni non più riprendibili (24 h per stopped, lost, retired). Barra: `server/services/worktree-session-reap.test.ts`.
- [x] 1.2 Controlli di sicurezza del giro dei 7 giorni riusati, più radice, prefisso e lsof ucciso letto come «non so».
- [x] 1.3 Processi con cwd dentro fermati prima della rimozione.
- [x] 1.4 Mutanti di `scripts/worktree-idle-sweep.mutants.ts` riallineati.
