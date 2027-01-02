### Requirement: BGVIS-11 — Una chat che aspetta la sua card, una mail o un job schedulato lo dice

Una chat il cui turno è chiuso e che aspetta qualcosa che non gira in nessun suo
processo SHALL averlo come compito della mappa dello stato di attenzione, con
questi `kind` (contratto col client):

- `card-wait`: la card della chat (`assigned_topic_id`, o `topic_id` dopo che il
  parcheggio l'ha svuotato) è tornata in `todo` con `dispatch_state = 'waiting'`
  e un `wait_reason` (etichetta: il `wait_reason`; il chip `waiting` rimasto su
  una card in review o in backlog senza motivo è un chip vecchio, non un'attesa), fa i check pre-review confermati dal registro vivo del gate
  (`checks_state = 'running'` da solo non basta: `isChecksHold`; etichetta «check
  pre-review»), o ha il land accodato nella fase CI e non ancora confermato su
  main (`land_intent` con `stage = 'ci'` su una card in review, non `landed`;
  etichetta «merge in coda»);
- `mail`: un'attesa di mail aperta e non scaduta con proprietario la chat o la
  sua card (etichetta: il mittente atteso);
- `scheduled`: un job agente in modalità `keep` la cui ultima corsa ha usato la
  chat, acceso e con la prossima corsa nel futuro, o con una corsa aperta
  (etichetta: il nome del job; `recurring: true` se non è un `at`, così non
  conta come attesa che chiude).

Sono letti dal database (`server/attention/external-waits.ts`), quindi un
riavvio li ricostruisce, e uno salvato che il database non ha più esce, anche
su una chat `idle` (un job ricorrente non conta come attesa). Un frame di card
che non muove i campi dell'attesa (`task:usage-live`, un commento) non rifà la
lettura. Ogni
transizione (una card parcheggiata o ripresa, i suoi check, il land; un'attesa
di mail creata, abbinata, scaduta o ritirata (anche a richiesta); un job creato, cambiato, rinviato,
cancellato, una corsa partita o finita) SHALL riscrivere la mappa della chat ed
emettere `background:changed`. Anche i cambi dei sottoagenti (BGVIS-10) SHALL
emettere `background:changed`, non solo `attention:updated`.

Questi compiti tengono la chat `working` per la persona, ma NON SHALL essere
lavoro del processo: né la macchina delle fasi allo `Stop`
(`countingTasks`), né la fine del processo o il reaper (sopravvivono a
`processEnded`), né la grazia T7, né lo Stop del compositore
(`composerStopsTasks`) li leggono.

#### Scenario: una card in attesa si vede nella sua chat e sparisce alla ripresa
- **GIVEN** una card assegnata a un topic che dichiara `wait_for_condition`
- **THEN** l'attenzione del topic ha un compito `card-wait` col `wait_reason`, lo
  stato è `working` e `countingTasks` vale 0
- **WHEN** il dispatcher riprende la card
- **THEN** il compito esce dalla mappa
  (`server/attention/external-waits.test.ts`)
