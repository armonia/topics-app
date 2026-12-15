# Le card senza progetto stanno sulla board, non in un progetto finto

## Perché
Per i lavori trasversali oggi si usa un progetto finto: una cartella con il solo `CLAUDE.md`, dispatch in pausa, su cui una sincronizzazione dei promemoria posta le card. Il modello però ha già il posto giusto: il board id riservato `_none` (`UNASSIGNED_PROJECT_ID`, `server/services/tasks/shared-constants.ts`), che il dispatcher salta e che la board globale mostra nel filtro «Senza progetto». Mancano due porte:
- **Una chat senza cartella di progetto non può creare card.** `resolveSession` (`server/routes/tasks-guards.ts`) restituiva null e ogni rotta di sessione rispondeva 400 `no_project`: un coordinatore che vive nella home doveva scegliere un progetto, cioè il progetto finto.
- **Nel drawer «Sposta su…» non offre «Senza progetto».** Una card entra in un progetto con un gesto, e non può uscirne.

## Cosa cambia
- **T1 (KANBAN-143).** Una chat che esiste ma non ha cartella di progetto lavora la board delle card senza progetto: `create_task` le crea lì, `list_tasks` legge solo quelle. La card legata alla chat, se c'è, resta la sua board. Una chiave di sessione sconosciuta resta rifiutata.
- **T2 (KANBAN-144).** «Sposta su…» nel drawer ha in cima «Senza progetto»; il chip del progetto di una card senza progetto dice la stessa parola.

## Fuori (card a parte, sul Mac, bloccata da questa)
- Portare la sincronizzazione dei promemoria e lo script che apre le card a postare su `/api/boards/_none/tasks` (la rotta REST lo accetta già: nessun codice qui).
- Spostare le card del progetto finto su «Senza progetto» con conteggio prima e dopo, e mettere la cartella in Archivio. Sono dati e file della macchina di chi usa l'app: non si toccano da un nodo.

## Barra
`specs/acceptance.md`. Ciò che è verde resta verde: typecheck, lint, deadcode, `test:touched`.

## Deciso da me
- Nessuna migration e nessuna colonna nuova: `_none` esiste già ed è letto da dispatcher, board e filtri. Rendere `tasks.project_id` nullable toccherebbe ogni query per guadagnare niente.
- Le card senza progetto restano senza dispatch automatico (un agente ha bisogno di una cartella): è lo stesso comportamento del progetto finto, che aveva il dispatch in pausa.
