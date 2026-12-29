# Menzioni `@` universali

`@` nel campo di scrittura proponeva solo i file del progetto. Ora cita chat, sessioni di
terminale, card, progetti, file, cartelle, agenti e canali (MENTION-01, -02, -03).

- Il riferimento viaggia nel testo come link (`shared/mention.ts`): nessuna colonna nuova.
- Il motore riceve una nota con tipo, id e nome, in Bun e in Rust.
- Un file citato ora è un riferimento: il suo contenuto non viene più incollato nel messaggio.

Fuori: notifiche alla chat citata; `@` nei commenti delle card e nel campo della nuova tab;
le chat archiviate.

## Foto e video

`evidence/`: menu e messaggio inviato a 1440, tablet (834) e telefono (390), chiaro e
scuro; `mention.webm` (undici secondi). La tastiera del telefono è simulata accorciando il
`visualViewport`.
