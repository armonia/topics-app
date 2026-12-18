# CI canali: notturno, job macOS, rosso di main sulla board

**Perché.** `channels.yml` girava solo quando cambiava `services/channels/**`: una dipendenza o l'immagine del runner potevano rompere i canali senza che nessuno lo vedesse, il muro (sandbox-exec) non era mai provato su macOS e un rosso non arrivava a nessuno.

**Cosa.**
- `channels.yml` ha un giro notturno su main (03:41 UTC) e un job `macos-latest` con i test che esistono solo sul Mac (muro, manifest, handoff, riavvio, `tools_layout`).
- Il giro del server di `dependency-audit-alert.ts` legge anche `channels.yml` su main (push e notturno, mai le PR): un rosso apre una card «Channels CI is red on main» in «Ti aspetta» sulla board dell'impostazione `securityAlertsProjectId`, il verde successivo la chiude. Un run annullato o saltato non è un verdetto: vale il precedente.
- L'impostazione accetta l'id di board o l'id del progetto; la card nasce sempre sulla board (`projectIdForPath` del percorso del progetto).

**Fuori.** La cura del rosso del 17/12 (PR #3939, ramo passive-library) sta su quel ramo.

**Barra.** `bun test server/boot/dependency-audit-alert.test.ts server/boot/channels-ci-wiring.test.ts` esce 0; dopo il land, `channels.yml` lanciato a mano su main ha verdi i job `channels` e `macos`.
