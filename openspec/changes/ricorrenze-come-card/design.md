# Design

## Dove vive cosa
- `server/schedule/store.ts`: l'azione `card` prende i campi facoltativi `prompt` e `model`. Senza `prompt` è la card programmata di prima (un titolo a orario) e si comporta come prima.
- `server/schedule/card-action.ts`: con `prompt` la card nasce con descrizione = prompt e modello = `model`.
- `server/schedule/recurring-report.ts`: la regola pura `reportClosesItself` e la query che dice se una card è nata da una ricorrenza d'agente (riga di `scheduled_job_runs` con `task_id` e un job la cui azione ha `prompt`).
- `server/services/tasks/status.ts`: dopo il passaggio in review di un agente, se la regola dice sì, il sistema chiude la card con `closeProof` = riassunto della consegna (la porta di sistema che già esiste, come il triage del backlog).
- `server/schedule/convert-agent-job.ts`: la conversione. Rifiuta senza `confirmedProjectId` o con una board che non esiste; rifiuta anche un job con `agentId` (una card non sa ancora girare come agente di registro: il job resta agente invece di perdere l'agente); scrive un'unica riga (stesso `id`): `action_json` diventa `card` con `text` = nome del job, `prompt`, `model`; `project_id` = la board confermata; `deliver_json`, `schedule_json`, `policy_json` e le righe dei giri non si toccano.
- `POST /api/scheduled-jobs/:id/convert-to-card` con `{ projectId }`: la conferma è la board nominata da una persona.

## Domanda o decisione
La domanda conta solo se è vera: un `human_ask` scritto dall'agente o una domanda nel thread. La frase di ripiego che la board scrive da sé (`reviewAskFallback`) non è una domanda.

## Codice
Una consegna con commit (`delivery_commit` o `delivery_branch` già noti al passaggio) resta in review: il codice si guarda.

## Destinatari
`server/schedule/deliver/run-delivery.ts` (`cardOutcome`): il giro che ha fatto nascere una card ricorrente d'agente si chiude alla nascita, ma non consegna nulla finché la card è al lavoro. Quando la card è `done` o in review consegna il riassunto di consegna (con la domanda, se in review), una volta sola; la finestra è di sette giorni invece di uno.
