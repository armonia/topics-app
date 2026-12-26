### Requirement: NOTIF-ROUTE-01 — Un avviso ha un tipo solo e una decisione sola su dove esce

I tipi SHALL essere i cinque gruppi della campanella (`decide`, `broken`, `quota`, `look`,
`finished`), dichiarati una volta in `shared/notice-routing.ts` e letti da lì anche da
`bellGroups.ts`. Il sesto gruppo, `system`, elenca soltanto: non manda avvisi e non ha una preferenza. L'errore di una chat o di un terminale SHALL uscire come `broken`, così chi
spegne «Finite» lo sa lo stesso; in campanella la sua riga resta tra le finite. La campanella SHALL ricevere sempre tutto. Se e dove un avviso esce SHALL
deciderlo una funzione sola, `routeNotice` (`server/notices/routing.ts`), e ogni spinta SHALL
passare da `sendNotice`, che pretende il tipo. Ciò che sa solo il dispositivo (interruttore
generale, suono, «anche sulla chat aperta», Non disturbare) SHALL restare lì e SHALL poter
solo togliere.

Senza una scelta scritta, il comportamento SHALL essere quello di prima delle preferenze: ogni
canale acceso, il tono di sempre, i silenziati e i dispositivi spenti o revocati che tacciono.
Una preferenza illeggibile SHALL valere come nessuna scelta, mai come silenzio.

#### Scenario: chi aggiorna non se ne accorge
- **GIVEN** un'installazione con telefoni accesi, spenti e revocati, e nessuna preferenza
- **WHEN** esce un avviso di un tipo qualsiasi
- **THEN** SHALL raggiungere gli stessi dispositivi di prima, con lo stesso suono

#### Scenario: la tabella non si legge
- **WHEN** la lettura delle preferenze fallisce
- **THEN** l'avviso SHALL uscire come se non ci fossero scelte
