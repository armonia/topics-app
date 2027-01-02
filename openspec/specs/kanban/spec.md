## Purpose

Specifies behavioral scenarios for the Kanban board system including board rendering, task CRUD, drag-drop reordering, approval workflows, filters, agent assignment, board settings, and multi-board views.

## Background

Common preconditions shared across scenarios:
- The user is logged into Topics App at http://localhost:3333
- A topic with a linked project folder exists and is selected
- The kanban board pane is visible with columns loaded

## Requirements

### Requirement: KANBAN-01 — Board Rendering, Task CRUD & Drag-Drop

The system SHALL render a kanban board with five status columns, support creating, viewing, editing, and deleting tasks, and allow drag-drop to move or reorder tasks.

#### Scenario: Board renders with all five columns
- **GIVEN** the kanban board is loaded for a project
- **WHEN** the board finishes loading
- **THEN** five columns are visible: Backlog, Todo, In Progress, Review, and Done

#### Scenario: Column headers show labels and task counts
- **GIVEN** the board has tasks distributed across multiple columns
- **WHEN** the board renders
- **THEN** each column header displays its label
- **AND** each column header shows a count of tasks in that column

#### Scenario: Create new task via inline input
- **GIVEN** a column is visible on the board
- **WHEN** the user clicks the Add button in the column
- **THEN** an inline text input appears in that column
- **AND** after typing a task description and pressing Enter the new task appears in the column

#### Scenario: Task card displays summary information
- **GIVEN** a task exists in a column
- **WHEN** the board renders
- **THEN** the task card shows the task description text

#### Scenario: Task card shows priority indicator
- **GIVEN** a task has a priority level assigned
- **WHEN** the board renders
- **THEN** the task card displays a visual priority indicator

#### Scenario: Task card shows assigned agent badge
- **GIVEN** a task is assigned to an agent
- **WHEN** the board renders
- **THEN** the task card displays the assigned agent name or badge

#### Scenario: Task detail panel opens on card click
- **GIVEN** a task card is visible on the board
- **WHEN** the user clicks on the task card
- **THEN** a detail panel opens showing the full task information
- **AND** the panel contains the task description

#### Scenario: Edit task description in detail panel
- **GIVEN** the task detail panel is open
- **WHEN** the user clicks on the description area and types a new description
- **AND** clicks the Save button
- **THEN** the updated description is saved and visible in the detail panel

#### Scenario: Delete task from detail panel
- **GIVEN** the task detail panel is open for a task
- **WHEN** the user clicks the delete or archive action
- **THEN** the task is removed from the board column

#### Scenario: Drag task between columns changes status
- **GIVEN** a task is in the Todo column
- **WHEN** the user drags the task card to the In Progress column
- **THEN** the task moves to the In Progress column
- **AND** the task is no longer visible in the Todo column

#### Scenario: Drag reorder tasks within a column
- **GIVEN** a column contains multiple tasks
- **WHEN** the user drags a task above another task in the same column
- **THEN** the task order within the column changes to reflect the new position

#### Scenario: Reorder tasks beyond the drawn window
- **GIVEN** a hand-ordered column has more tasks than fit in its visible window
- **WHEN** the user drags a task to a later position with mouse auto-scroll, or moves it there with the keyboard
- **THEN** the task order SHALL change on the server
- **AND** the active task SHALL remain registered during the drag

#### Scenario: Loading state while board fetches data
- **GIVEN** the user navigates to a project board
- **WHEN** the board data is being fetched
- **THEN** a loading indicator is displayed until the board renders

#### Scenario: Error state when board fails to load
- **GIVEN** the board data fetch encounters a network or server error
- **WHEN** the board attempts to render
- **THEN** an error message or empty state is displayed instead of columns

> Note: Error state behavior has limited E2E test coverage; may be a gap.

#### Scenario: Real-time update when another user creates a task
- **GIVEN** the board is open and connected via WebSocket
- **WHEN** another user or agent creates a task in the same project
- **THEN** the new task appears on the board without requiring a manual refresh

#### Scenario: Real-time update when another user moves a task
- **GIVEN** the board is open and connected via WebSocket
- **WHEN** another user or agent moves a task to a different column
- **THEN** the board reflects the new column placement without requiring a manual refresh

> Note: WebSocket broadcast for board updates is also relevant to real-time sync behavior across the app.

#### Scenario: Task card has drag handle for reordering
- **GIVEN** a task card is visible on the board
- **WHEN** the user looks at the task card
- **THEN** a drag handle element is visible for initiating drag operations

### Requirement: KANBAN-02 — Workflows -- Approvals, Filters, Agent Assignment & Settings

The system SHALL support approval workflows for task transitions, filtering tasks by status/priority/agent, managing board settings, board memory entries, and viewing tasks across multiple project boards.

#### Scenario: Approval banner visible on tasks pending approval
- **GIVEN** a task has a pending approval for a status transition
- **WHEN** the board renders
- **THEN** the task card displays an approval required banner

#### Scenario: Review button opens approval modal
- **GIVEN** a task card shows an approval required banner
- **WHEN** the user clicks the Review button on the banner
- **THEN** an approval review modal opens

#### Scenario: Approval modal shows confidence score and justification
- **GIVEN** the approval review modal is open
- **WHEN** the modal content loads
- **THEN** the modal displays the confidence score as a percentage
- **AND** the modal displays the justification text

#### Scenario: Approve action closes modal and moves task
- **GIVEN** the approval review modal is open with Approve and Reject buttons visible
- **WHEN** the user clicks the Approve button
- **THEN** the modal closes
- **AND** the task transitions to the target status column

#### Scenario: Reject action closes modal and returns task
- **GIVEN** the approval review modal is open
- **WHEN** the user clicks the Reject button
- **THEN** the modal closes
- **AND** the task remains in its current column

#### Scenario: Status filter narrows visible tasks
- **GIVEN** the board has tasks in multiple columns
- **WHEN** the user selects a specific status from the status filter dropdown
- **THEN** only tasks matching that status are visible
- **AND** tasks in other columns are hidden

#### Scenario: Priority filter shows only matching priority
- **GIVEN** the board has tasks with different priority levels
- **WHEN** the user selects a priority level from the priority filter dropdown
- **THEN** only tasks with the matching priority are visible
- **AND** tasks with other priorities are hidden

#### Scenario: Agent filter shows only assigned tasks
- **GIVEN** the board has tasks assigned to different agents and some unassigned
- **WHEN** the user types an agent name in the assigned-to filter input
- **THEN** only tasks assigned to that agent are visible
- **AND** unassigned tasks and tasks assigned to other agents are hidden

#### Scenario: Clear filters button resets all filters
- **GIVEN** one or more filters are active on the board
- **WHEN** the user clicks the Clear filters button
- **THEN** all filters are reset
- **AND** all tasks across all columns become visible again

#### Scenario: Board settings panel opens via gear button
- **GIVEN** the board is rendered
- **WHEN** the user clicks the settings gear button
- **THEN** the board settings panel opens

#### Scenario: Toggle require approval setting
- **GIVEN** the board settings panel is open
- **WHEN** the user toggles the "Require approval to mark as Done" checkbox
- **THEN** the checkbox state changes to reflect the new value

#### Scenario: Board settings persist after close and reopen
- **GIVEN** the user has toggled a setting and saved
- **WHEN** the user closes and reopens the board settings panel
- **THEN** the previously toggled setting retains its saved value

#### Scenario: Cancel settings discards changes
- **GIVEN** the board settings panel is open with unsaved changes
- **WHEN** the user clicks the Cancel button
- **THEN** the settings panel closes without saving the changes

#### Scenario: Board memory panel shows entries
- **GIVEN** a board has memory entries stored
- **WHEN** the user opens the Board Memory pane
- **THEN** the memory entries are listed with their content

#### Scenario: Add new memory entry with tags
- **GIVEN** the Board Memory pane is open
- **WHEN** the user types a memory entry in the textarea and fills in comma-separated tags
- **AND** clicks the Save button
- **THEN** the new memory entry appears in the memory list

#### Scenario: AllBoardsPane shows tasks across multiple projects
- **GIVEN** multiple projects have kanban boards with tasks
- **WHEN** the user navigates to the All Boards view
- **THEN** tasks from all projects are visible in a combined view

#### Scenario: Project label badges on cards in AllBoardsPane
- **GIVEN** the All Boards view is showing tasks from multiple projects
- **WHEN** the user views task cards
- **THEN** each task card displays a project label badge indicating which project it belongs to

#### Scenario: Task escalation indicator on card
- **GIVEN** a task has been escalated
- **WHEN** the board renders
- **THEN** the task card displays an escalation indicator

> Note: Task escalation feature exists in the source code but has limited E2E test coverage; may be a gap.

#### Scenario: Dismiss escalation on task
- **GIVEN** a task card shows an escalation indicator
- **WHEN** the user dismisses the escalation
- **THEN** the escalation indicator is removed from the task card

> Note: Escalation dismissal exists in the source code but has limited E2E test coverage; may be a gap.

### Requirement: KANBAN-03 — Board Memory & Tags

The system SHALL provide a board memory panel that lists stored memory entries with tags, supports adding new entries with comma-separated tags, displays entry metadata with timestamps and source, synchronizes in real-time via WebSocket, and shows an empty state when no entries exist.

#### Scenario: Board memory panel displays entry count in header
- **GIVEN** the board memory panel is open for a project
- **WHEN** memory entries exist
- **THEN** the header shows "Board Memory" with a count in parentheses (e.g., "(5)")

#### Scenario: Memory entries display content and tags
- **GIVEN** memory entries are loaded in the board memory panel
- **WHEN** the entries render
- **THEN** each entry shows its text content in a bordered card
- **AND** each entry displays its tags as colored badges above the content
- **AND** tag colors are assigned based on tag name (decision=amber, plan=blue, handoff=purple, summary=green)

#### Scenario: Memory entries show relative timestamp and source
- **GIVEN** memory entries are displayed
- **WHEN** the user views an entry
- **THEN** a relative timestamp appears (e.g., "5m ago", "2h ago")
- **AND** the source label (e.g., "user") is displayed if present

#### Scenario: Empty state shown when no memory entries exist
- **GIVEN** the board memory panel is open
- **WHEN** no memory entries have been stored
- **THEN** an italic placeholder message is displayed: "No memory entries yet. Agents will store decisions, plans, and handoffs here."

#### Scenario: Adding a memory entry with content and tags
- **GIVEN** the board memory panel is open
- **WHEN** the user types content in the textarea and enters comma-separated tags in the tags input
- **AND** clicks the "Save" button
- **THEN** the entry is created via boardMemoryApi.create with the content, parsed tags, and source "user"
- **AND** the textarea and tags input clear after successful save
- **AND** a "Saved" confirmation appears briefly

#### Scenario: Save button is disabled when content is empty
- **GIVEN** the board memory panel add form is visible
- **WHEN** the content textarea is empty
- **THEN** the Save button is disabled with reduced opacity
- **AND** clicking it has no effect

#### Scenario: Keyboard shortcut submits memory entry
- **GIVEN** the content textarea has text entered
- **WHEN** the user presses Cmd+Enter (or Ctrl+Enter)
- **THEN** the memory entry is submitted without clicking the Save button

#### Scenario: Save error displays temporary error message
- **GIVEN** the user submits a new memory entry
- **WHEN** the API call fails
- **THEN** a red "Failed to save memory" error message appears
- **AND** the error message disappears after 3 seconds

#### Scenario: WebSocket message adds new entry in real-time
- **GIVEN** the board memory panel is open and connected via WebSocket
- **WHEN** a "board:memory_added" WebSocket message arrives for the same project
- **THEN** the new memory entry appears at the top of the memory list without a manual refresh

#### Scenario: Refresh button reloads memory entries
- **GIVEN** the board memory panel is open
- **WHEN** the user clicks the refresh button in the header
- **THEN** the memory entries are reloaded from the server
- **AND** the refresh icon spins during loading

### Requirement: KANBAN-05 — Gate di consegna umano (Review → Done)

Le azioni della card e del dettaglio SHALL offrire «Landa su main» solo per un
ramo di consegna con lavoro da integrare: modifiche committate misurate oppure
un commit registrato se le statistiche non sono disponibili. Modifiche non
committate rilevate bloccano il merge e NON SHALL offrire quel comando.
Una sola sessione o un ramo creato per un'analisi NON SHALL bastare. Una consegna
misurata vuota o gia integrata/superata NON SHALL proporre il merge. La lettura
di questi dati NON SHALL aggiungere sonde git o richieste per ogni card.
Un'opzione storica dell'agente con l'etichetta riservata del merge NON SHALL
reintrodurre il comando quando non e applicabile; le altre risposte restano.

#### Scenario: analisi senza modifiche sul ramo
- **GIVEN** un task in review con agente e ramo, zero file modificati e nessun commit consegnato
- **WHEN** si apre il task o si guardano le azioni della card
- **THEN** «Landa su main» non compare e restano le azioni di approvazione e revisione
- **AND** una consegna con modifiche da integrare continua a offrire il merge

> Promoted verbatim from `openspec/changes/kanban-agent-authoring/`, which was never archived. It ships: `review_needs_summary` (409) is in `server/routes/tasks.ts:65`, `reviewed_by` is written on approval, and `tests/e2e/board.spec.ts` BOARD-05 covers the gate.
> The text is kept in the original Italian on purpose: promoting it is a move,
> not a rewrite, and a translation would be a second chance to drift from what
> the tests actually pin.

Un agente SHALL NOT poter portare un task a `done`. Il completamento da parte di un agente
SHALL spostare il task in `review` e registrare un'approvazione pendente. La transizione
`review → done` SHALL essere consentita solo a un attore umano. Un rifiuto SHALL riportare
il task a `in_progress` e registrare un commento.

Una consegna SHALL NOT essere muta: un agente non può portare un task in `review` se il
thread non contiene almeno un suo commento (autore ≠ `user`/`system`) — la card in review
mostra sempre l'ultima parola dell'agent e senza commenti l'umano deciderebbe
alla cieca. Il rifiuto (`review_needs_summary`, 409) SHALL istruire l'agent a postare una
sintesi di 1-2 frasi e riprovare. Unica eccezione al gate `done`: gli **step propri**
(KANBAN-08), che l'agent chiude direttamente.

#### Scenario: main entra nel ramo prima dei check
- **GIVEN** una consegna di un agente su un ramo rimasto indietro rispetto a `main`
- **WHEN** partono i check pre-review
- **THEN** `main` SHALL essere riportato dentro il ramo PRIMA di misurare, una volta per consegna, e la nota SHALL restare nel filo
- **AND** se il riallineamento non è possibile (conflitto, albero sporco) quello SHALL essere il verdetto: 409 con i file, nessun comando eseguito

La consegna NON SHALL tenere fermo l'agente (dal 25/12/2026: cinque consegne
avevano passato 44 minuti su 204 appese a `update_task`). La richiesta SHALL essere
risposta entro la gamba chiesta più un margine, qualunque passo stia girando
(hook, pubblicazione, riallineamento, anteprima, check); `update_task` SHALL
rispondere entro 5 s e dire di chiudere il turno. Una card con la consegna in
corso e nessun turno aperto NON SHALL essere risvegliata, sollecitata o contata
come tentativo. Un rifiuto arrivato dopo la risposta SHALL essere scritto sulla
card da qualunque stato la consegna sia partita. Se la card è `in_progress`, legata
a una chat e non presa da una persona, il rifiuto SHALL risvegliare l'agente, al
massimo 3 volte di fila senza una parola di una persona; oltre, la card SHALL essere
parcheggiata per una persona. In ogni altro caso la risposta NON SHALL promettere un
risveglio. Una card che entra in review senza un turno aperto SHALL avere la stessa
anteprima e la stessa pulizia della cartella di lavoro di una consegnata a turno vivo.

#### Scenario: check lenti, risposta subito
- **GIVEN** una consegna con un check che non finisce
- **WHEN** l'agente chiama `update_task(status='review')`
- **THEN** lo strumento SHALL rispondere entro 5 s e la card SHALL restare `in_progress` con i check in corso
- **AND** a check verdi la card SHALL passare in review da sola, e a check rossi l'agente SHALL essere risvegliato con l'output

#### Scenario: il client smette di aspettare i check
- **GIVEN** una consegna a cui il cancello ha risposto 202 e un client che non richiama più
- **WHEN** i check finiscono
- **THEN** il server SHALL applicare da sé l'esito: verdi, la card passa in review con la stessa consegna; rossi, resta in lavorazione con il rosso nel filo

#### Scenario: la consegna muta è rifiutata
- **GIVEN** un task lavorato da un agent senza alcun suo commento nel thread
- **WHEN** l'agent chiama `update_task(status='review')`
- **THEN** l'operazione è rifiutata (`review_needs_summary`) con istruzioni per la sintesi
- **AND** dopo `comment_task(<sintesi>)` la stessa transizione riesce

#### Scenario: l'agente consegna in Review, non in Done
- **GIVEN** un task `in_progress` lavorato da un agente
- **WHEN** l'agente chiama `update_task` con `status = done`
- **THEN** l'operazione è rifiutata
- **AND** l'agente può invece portarlo a `review`, creando un'approvazione pendente

#### Scenario: solo l'umano chiude
- **GIVEN** un task in `review` con approvazione pendente
- **WHEN** l'umano approva dalla approval modal
- **THEN** il task passa a `done` con `reviewed_by` valorizzato
- **AND** lo stesso passaggio richiesto da un agente resta rifiutato

#### Scenario: reject rimanda in lavorazione
- **GIVEN** un task in `review`
- **WHEN** l'umano rifiuta con un commento
- **THEN** il task torna in `in_progress` e il commento è visibile nel thread

#### Scenario: a fresh session reads the existing feedback before working
- **GIVEN** a rejected task with saved discussion and no resumable agent session
- **WHEN** the task starts in a new session, including a fan-out attempt
- **THEN** its kickoff explicitly requires `get_task` and reading the full discussion before planning or modifying files
- **AND** the saved human feedback remains available through that tool without duplicating the entire thread in the kickoff.

### Requirement: KANBAN-06 — Feed globale multiprogetto via MCP

> Promoted verbatim from `openspec/changes/kanban-agent-authoring/`. It ships: `scope: 'project' | 'all'` is an argument of the MCP `list_tasks` tool (`server/mcp/topics-mcp-server.ts:261`), covered by BOARD-07 and BOARD-19.
> The text is kept in the original Italian on purpose: promoting it is a move,
> not a rewrite, and a translation would be a second chance to drift from what
> the tests actually pin.

`list_tasks` SHALL accettare `scope: project | all`. Con `scope = all` il sistema SHALL
restituire un feed piatto dei task di tutti i progetti, ciascuno etichettato con il proprio
progetto, paginato a cursore. `scope = project` (default) SHALL limitare al progetto della
sessione.

#### Scenario: scope all attraversa i progetti
- **GIVEN** task in due progetti diversi
- **WHEN** l'agente chiama `list_tasks` con `scope = all`
- **THEN** riceve task di entrambi i progetti, ognuno con l'etichetta del progetto

#### Scenario: scope project è il default
- **GIVEN** una sessione legata al progetto P
- **WHEN** l'agente chiama `list_tasks` senza `scope`
- **THEN** riceve solo i task di P

### Requirement: KANBAN-SHORT-TASK-ID-01 — get_task accetta l'id breve che gli agenti citano

Gli agenti citano nei commenti i primi 8 caratteri dell'id di una card. Quando `get_task` (e `resolve_tab` sul link di una card) riceve un riferimento di almeno 8 caratteri che è prefisso di UN solo id della board, SHALL restituire quella card. Quando il prefisso ne colpisce più d'una, SHALL rispondere 409 con l'elenco dei candidati, senza indovinare. Un riferimento più corto di 8 caratteri non è un id breve e SHALL restare 404.

#### Scenario: id breve univoco
- **GIVEN** una card il cui id inizia con `b65c8543`
- **WHEN** l'agente chiama `get_task` con `b65c8543`
- **THEN** la risposta SHALL essere la card

#### Scenario: prefisso ambiguo
- **GIVEN** due card della stessa board i cui id iniziano con lo stesso prefisso di 8 caratteri
- **WHEN** l'agente chiama `get_task` con quel prefisso o `resolve_tab` con il link breve della card
- **THEN** la risposta SHALL essere 409 con `code` `ambiguous_task_id` e l'elenco dei candidati

Lo stesso riferimento breve SHALL valere per ogni argomento di ogni strumento che riceve l'id di una card (`task_id`, `parent_task_id`, `blocked_by_task_id`, `until_task_id`, `approve_task_ids`), con le stesse risposte: un prefisso ambiguo o sconosciuto non scrive nulla. La risoluzione SHALL stare in un solo punto per le rotte degli agenti.

#### Scenario: uno strumento nuovo riceve l'id di una card
- **GIVEN** un argomento `…task_id` aggiunto al catalogo degli strumenti senza il suo caso di prova
- **WHEN** girano i test
- **THEN** `server/mcp/card-tools.test.ts` SHALL fallire

### Requirement: KANBAN-07 — Auto-dispatch reattivo (opt-in)

> Promoted verbatim from `openspec/changes/kanban-agent-authoring/`. It ships: the global switch lives on the reserved `project_id='*'` row behind `/api/all-boards/settings` (`server/routes/tasks.ts:1985`), covered by BOARD-06 and BOARD-08.
> The text is kept in the original Italian on purpose: promoting it is a move,
> not a rewrite, and a translation would be a second chance to drift from what
> the tests actually pin.

L'interruttore di avvio (`auto_dispatch`) SHALL essere **globale** — un solo switch per
tutte le board (riga riservata `board_settings.project_id='*'`), esposto come toggle
nell'header di ogni board **inclusa la board generale** (il click sul pill È il toggle;
`GET/PATCH /api/all-boards/settings`, broadcast `board:dispatch` a ogni client). Quando
è attivo, un task che entra in `todo` (trascinato O creato direttamente lì da un umano)
SHALL innescare, dopo una finestra di grazia anti drag-through, il claim atomico del
task e l'avvio di un agent headless dedicato in una chat tab detached, isolato in un
git worktree quando `dispatch_use_worktree` è attivo. Cap di concorrenza, effort,
worktree e timeout restano **per board**. Il numero di agent concorrenti per board
SHALL essere limitato da `max_agents`; i tentativi per task da un retry-cap. L'agent
lavora fino a `review` (mai `done`, KANBAN-05). Con il flag disattivo (default) nessuno
spawn SHALL avvenire e nessun chip di dispatch SHALL comparire. La guardia
anti-ricorsione è strutturale: gli agent creano solo in `backlog` (KANBAN-03), quindi
il lavoro accodato da un worker non è mai auto-eleggibile.

Feedback SHALL essere sempre visibile sulla card: `queued → starting → working →
needs_input | delivered` via `dispatch_state`, e ogni interruzione (worktree impossibile,
progetto non risolvibile, turno morto, retry esauriti) SHALL parcheggiare il task con il
motivo in `dispatch_error` E un commento nel thread — mai un fallimento silenzioso solo
nei log. In review i due esiti sono distinti: `needs_input` ("serve te") quando l'ultima
parola dell'agent è un question block (risposta richiesta), `delivered` ("consegnato")
quando la consegna è pulita e attende solo l'approvazione.

Un turno che termina senza raggiungere `review` con il task ancora `in_progress` e il
topic ancora legato (tipicamente il timeout wall-clock che taglia un agent al lavoro)
SHALL **continuare sulla stessa sessione**: bump del tentativo (stesso retry-cap),
commento di sistema nel thread, e resume dello stesso topic/worktree con un nudge di
continuazione ("riprendi da dove eri, non ricominciare") — MAI un release+re-claim che
scarta la conversazione e fa ripartire l'agent da zero. Il parcheggio in `backlog`
avviene solo a cap esaurito. Il topic dell'agent SHALL nascere **background**
(archiviato = chiuso nel modello 2-stati): visibile in sidebar, MAI una tab che si
apre da sola su ogni client; la tab si apre solo dal bottone del task (che de-archivia)
e chiuderla non ferma la sessione.

Ogni task SHALL poter portare un **override di modello** (`tasks.model`, NULL = auto =
default del provider) scelto dal composer; il dispatcher lo copia sul topic alla
creazione insieme all'effort per-board.

Un input umano (risposta, reject) che arriva mentre il turno dell'agent sta ancora
terminando SHALL essere bufferizzato e consegnato sullo **stesso tab** al turn-end —
mai scartato (il task resterebbe orfano e il requeue spawnerebbe un agent nuovo senza
il contesto della conversazione). Rinominare task o step SHALL essere sempre sicuro:
il loop è id-based (kickoff, tool MCP e resume referenziano gli id, mai i titoli).

L'umano SHALL poter **fermare** un dispatch in corso (stop): il task è parcheggiato
(backlog + motivo nel thread) PRIMA del taglio del turno, così il turn-end trova il
task già spostato e NON ri-accoda un nuovo tentativo. Fermare un task SHALL uccidere
anche l'intero albero di processi che il suo agent ha generato (es. un test suite
lanciato col tool Bash e mai messo in background) — non solo il turno: un semplice
SIGINT al CLI lascia vivo esattamente il carico da cui lo stop dovrebbe far scappare.
L'uccisione è scoped al solo albero discendente del CLI di QUESTA sessione: il
worktree, il pty-bridge e le altre card SHALL restare intatti. Un task creato con
**plan_first** SHALL istruire l'agent a consegnare un piano sintetico in review
(question block "Approva il piano"/"Da rivedere") PRIMA di implementare; l'agent
implementa solo al resume con l'approvazione.

#### Scenario: stop umano di un dispatch in corso
- **GIVEN** un task con un agent al lavoro (chip working)
- **WHEN** l'umano preme Ferma
- **THEN** il task va in backlog con "Fermato da te" nel thread, il turno è abortito
- **AND** nessun nuovo tentativo parte da solo

#### Scenario: plan first
- **GIVEN** un task creato con plan_first
- **WHEN** l'agent parte
- **THEN** consegna un piano in review con quick-reply (senza implementare nulla)
- **AND** implementa solo dopo l'approvazione del piano

#### Scenario: task in todo parte da solo (flag on)
- **GIVEN** una board con `auto_dispatch` attivo
- **WHEN** un task entra in `todo` e vi resta oltre la finestra di grazia
- **THEN** il task è claimato (`in_progress`, chip `working`) e un agent lavora in una
  tab dedicata raggiungibile dalla card ("apri tab")
- **AND** alla consegna il task è in `review` con chip `serve te`

#### Scenario: nessun dispatch con flag off
- **GIVEN** l'interruttore globale `auto_dispatch` disattivo (default)
- **WHEN** un task viene creato o trascinato in `todo` su qualsiasi board
- **THEN** nessun agente viene spawnato automaticamente
- **AND** l'header della board mostra che l'auto-dispatch è spento

#### Scenario: il toggle è globale
- **GIVEN** l'interruttore spento e due board aperte (una di progetto e la generale)
- **WHEN** l'umano clicca il pill "agent: off" su una qualsiasi delle due
- **THEN** l'interruttore si accende per TUTTE le board e ogni header aperto si aggiorna
  (broadcast, non refresh)

#### Scenario: drag-through non spawna
- **GIVEN** una board con `auto_dispatch` attivo
- **WHEN** un task attraversa `todo` e ne esce prima della finestra di grazia
- **THEN** nessun claim avviene e il chip `in coda` viene rimosso

#### Scenario: interruzione visibile, mai silenziosa
- **GIVEN** una board con `auto_dispatch` attivo il cui progetto non è risolvibile o il
  cui worktree non può essere creato
- **WHEN** un task tenta il dispatch
- **THEN** il task è parcheggiato in `backlog` con il motivo in `dispatch_error` e nel
  thread commenti

#### Scenario: timeout a metà lavoro = continuazione, non restart
- **GIVEN** un task `in_progress` il cui turno viene tagliato dal timeout wall-clock
- **WHEN** il turn-end trova il task ancora in_progress col topic legato
- **THEN** il tentativo è incrementato e l'agent riprende SULLA STESSA sessione
  (stesso topic, stesso worktree) con un nudge di continuazione
- **AND** il thread mostra "l'agent continua sulla stessa sessione (tentativo n/cap)"
- **AND** solo a cap esaurito il task è parcheggiato in backlog

#### Scenario: un turno fallito su una card spostata a mano non si azzera
- **GIVEN** un task `in_progress` con un turno vivo, che l'umano sposta a mano in `backlog` (o `todo`) mentre il turno gira
- **WHEN** quel turno finisce MALE (errore, contesto pieno, watchdog: uno degli esiti che consumano un tentativo)
- **THEN** la card SHALL portare il chip `failed` con il motivo in `dispatch_error` e un commento di sistema nel thread
- **AND** un turno finito BENE (`end_turn`) SHALL invece spegnere il chip e basta: la card è dell'umano e non c'è niente da annunciare
- **AND** ciò che `consumesAttempt` considera gratuito (stop a mano, riavvio del server, sessione persa, API satura) NON SHALL lasciare chip: quei turni ripartono

#### Scenario: la sessione agent non apre tab da sola
- **GIVEN** un dispatch che crea il topic dell'agent
- **WHEN** il topic nasce
- **THEN** nasce archiviato (background): nessuna tab spunta nella tabbar di alcun client
- **AND** il bottone "apri tab" del task lo de-archivia e apre la tab on demand

#### Scenario: il chip «in coda» non sopravvive all'uscita da Todo
- **GIVEN** una card con `dispatch_state = 'queued'`, cioè la promessa «il dispatcher ti prende fra poco»
- **WHEN** la card viene spostata FUORI da Todo, verso qualunque altra colonna
- **THEN** il chip e il suo motivo (`dispatch_error`, la frase che il badge dice a voce alta) SHALL spegnersi ENTRAMBI nella STESSA scrittura che sposta la card, e comparire già spenti nel task che quella scrittura restituisce
- **AND** il motivo non SHALL sopravvivere al chip: una riga che porta «tetto agenti pieno» senza più una coda dietro è la stessa bugia in corpo minore
- **AND** questo SHALL valere anche dopo un riavvio del server, perché la regola sta nella scrittura e non in un timer tenuto in memoria
- **AND** `todo → todo` NON è un'uscita: una PATCH che ripassa lo stesso stato lascia la card in coda

#### Scenario: un turno vivo non si nasconde
- **GIVEN** una card con `dispatch_state` `starting` o `working`, cioè un agente che può essere davvero partito
- **WHEN** la card viene trascinata in un'altra colonna
- **THEN** il chip SHALL restare, e con lui il comando «Ferma», che è l'unico che serve
- **AND** lo stesso SHALL valere per i chip che descrivono un parcheggio (`waiting`, `failed`, `blocked`, `stopped`): non sono una coda

#### Scenario: nel checkout vivo non si riscrive l'indice né l'albero
- **GIVEN** una sessione (motore nativo, chat comprese, o CLI dispatchata col hook PreToolUse) il cui comando bash gira nel checkout vivo da cui il server di produzione esegue
- **WHEN** il comando è `git read-tree`, `checkout-index`, `update-index`, `rm`, `stash` (salvo `list`/`show`), `clean` (salvo `-n`) o `reset` con `--hard`, `--soft`, `--keep`, `--merge` o un commit posizionale
- **THEN** il comando SHALL essere rifiutato con un messaggio che indica le alternative (`git show <sha>:<file>`, `git merge-tree --write-tree` + `git archive`, `GIT_INDEX_FILE=$(mktemp)`, il proprio worktree), anche quando il percorso è scritto `cd ~/…`
- **AND** `git reset`, `git reset -q` e `git reset [HEAD] -- <path>` SHALL restare permessi: ricostruiscono l'indice da HEAD senza toccare l'albero, ed è la riparazione
- **AND** con `GIT_INDEX_FILE=<file>` (in linea o `export` in un segmento precedente) `read-tree` e `update-index` SHALL essere permessi, e `checkout-index` solo con `--prefix=` che punta fuori dal checkout
- **AND** in un worktree collegato gli stessi comandi SHALL restare permessi; merge, pull e commit non cambiano

### Requirement: KANBAN-08 — Task annidati (subtask a cascata)

> Promoted verbatim from `openspec/changes/kanban-agent-authoring/`. It ships: `parent_task_id` arrived with migration 034 and the board columns list root tasks only (`server/services/tasks.ts:456`), covered by BOARD-10.
> The text is kept in the original Italian on purpose: promoting it is a move,
> not a rewrite, and a translation would be a second chance to drift from what
> the tests actually pin.

Un task SHALL poter contenere sottotask a profondità illimitata (`parent_task_id`
self-referential, FK). Il parent SHALL essere impostato solo alla creazione (niente
re-parenting), rendendo i cicli impossibili per costruzione. Il parent SHALL vivere sulla
stessa board del figlio. Un task con sottotask aperti SHALL NOT poter passare a `done`
(qualsiasi attore, update o approvazione). L'archiviazione di un parent SHALL archiviare
ricorsivamente l'intero sottoalbero. I sottotask NON SHALL comparire come card sulle
colonne (né board di progetto né board generale: il feed è root-only) — vivono
nell'albero del dettaglio del padre e nel contatore di card (`↳ fatti/totali`); il
detail SHALL mostrare i sottotask come **albero** (espansione lazy, profondità
illimitata) con quick-add e navigazione padre↔figlio. Il dispatcher NON SHALL mai
claimare uno step come task indipendente (un sottotask in `todo` non accoda niente e
non mostra chip): il lavoro di uno step appartiene all'agent del suo root. Quando un
agent mette in `todo` uno step il cui padre non è in lavorazione, la risposta di
`create_task` e `update_task` SHALL dire che non partirà da solo, perché, e che per
l'ordine fra card autonome c'è `blockedByTaskIds`.

I sottotask del task assegnato a un agent sono la sua **checklist di step**: l'agent
dispatched SHALL crearli come piano visibile e SHALL poterli marcare `done` lui stesso
— unico carve-out al gate KANBAN-05, ristretto ai **discendenti stretti** del task
legato al suo topic (`assigned_topic_id`). Il deliverable (il task assegnato) resta
dietro il gate umano; il gate `open_subtasks` sull'approve garantisce che alla consegna
tutti gli step risultino smarcati.

Ogni sottotask ha il **proprio thread** di discussione (agent e umano possono
commentare lo step specifico). Un commento umano su un task il cui root di dispatch
(il più vicino antenato — o il task stesso — con `assigned_topic_id`) è in `review`
SHALL ri-kickare lo stesso agent con il testo e il riferimento allo step — stessa
semantica della risposta sul task principale: la risposta specifica non è mai un
commento passivo mentre il chip dice "serve te".

#### Scenario: uno step in Todo col padre fermo
- **GIVEN** uno step il cui padre è in backlog, in todo, in review o chiuso
- **WHEN** un agent lo mette in `todo`
- **THEN** la risposta dello strumento avvisa che non partirà e nomina `blockedByTaskIds`; col padre in lavorazione non aggiunge niente

#### Scenario: gli step non sono card
- **GIVEN** un task con sottotask
- **WHEN** l'umano guarda le colonne (progetto o board generale)
- **THEN** vede solo il task root col contatore `↳ n/m`; gli step compaiono solo
  nell'albero del dettaglio
- **AND** uno step trascinato in `todo` non avvia nessun agent e non mostra chip

#### Scenario: sottotask annidati a più livelli
- **GIVEN** un task A
- **WHEN** viene creato B con parent A, e C con parent B
- **THEN** `get_task(A)` elenca B e `get_task(B)` elenca C

#### Scenario: il parent non si chiude con figli aperti
- **GIVEN** un task con un sottotask non-done
- **WHEN** qualcuno tenta `done` (update o approve)
- **THEN** l'operazione è rifiutata (`open_subtasks`) finché i figli non sono completati
  o archiviati

#### Scenario: archive a cascata
- **GIVEN** un albero A → B → C
- **WHEN** A viene archiviato
- **THEN** B e C risultano archiviati

#### Scenario: l'agente spezza un task grande
- **GIVEN** un agent che lavora il task T
- **WHEN** chiama `create_task(text=..., parent_task_id=T)`
- **THEN** il sottotask nasce in `backlog` sotto T (l'umano decide se e quando mandarlo
  in lavorazione)

#### Scenario: l'agente smarca i propri step
- **GIVEN** il task T assegnato all'agent A (topic bound) con step S figlio di T
- **WHEN** A chiama `update_task(task_id=S, status='done')`
- **THEN** S passa a `done` (carve-out: S è un discendente stretto di T)
- **AND** lo stesso update su T stesso resta rifiutato (`agent_cannot_complete`)

#### Scenario: il carve-out non attraversa i task altrui
- **GIVEN** un task U non discendente del task assegnato all'agent A
- **WHEN** A tenta `update_task(task_id=U, status='done')`
- **THEN** l'operazione è rifiutata (`agent_cannot_complete`)

#### Scenario: rispondere sul thread di uno step ri-kicka l'agent
- **GIVEN** il task T assegnato all'agent A, in `review`, con step S figlio di T
- **WHEN** l'umano commenta sul thread di S
- **THEN** T torna `in_progress` e A riparte con il testo e il riferimento a S
- **AND** lo stesso commento con T già `in_progress` resta una nota nel thread di S

#### Scenario: aggiungere uno step a un task in review È l'assegnazione
- **GIVEN** il task T assegnato all'agent A, in `review`
- **WHEN** l'umano crea un sottotask sotto T (o sotto un suo step)
- **THEN** T torna `in_progress` e A riparte con il riferimento al nuovo step —
  nessun commento "fai anche X" richiesto
- **AND** con T in lavorazione il nuovo step atterra nell'albero e il resume prompt
  istruisce A a rileggere il task (get_task) prima di riprendere

### Requirement: KANBAN-09 — L'anteprima del risultato nel pannello di review

Una card può portare un `outputUrl`: l'indirizzo di ciò che il lavoro ha
prodotto, mostrato **dentro un iframe** nel pannello di review, così che chi
approva veda il risultato invece di doverselo andare a cercare.

Il sistema DEVE accettare **solo** schemi `http` e `https`. Il valore finisce in
un iframe, quindi non è un campo di testo qualunque: `file://` sarebbe una
lettura di file locale, `javascript:` sarebbe esecuzione di codice nella pagina
della board. Un valore che non è un URL http(s) DEVE essere rifiutato con un
errore che dice perché.

Una stringa vuota (o `null`) DEVE cancellare il campo, non salvare la stringa
vuota: «nessuna anteprima» è l'assenza del riquadro, non un iframe su niente.

Il valore DEVE sopravvivere alla lettura: quello che torna da `get()` è quello
che è stato scritto.

> Nota su come questo requisito è stato ritrovato. Non era stato mai scritto —
> era stato **tolto**: `server/services/tasks.test.ts` contiene
> `describe("outputUrl (KANBAN-09 review panel)")` e la spec saltava da
> `KANBAN-08` a `KANBAN-10`. Il test ha continuato a provarlo per tutto il
> tempo. È emerso il 25/08/2026 dalla passata di tracciabilità che lega i test
> ai requisiti, ed è il caso limite di ciò che quel lavoro cerca: non una
> funzionalità senza requisito, ma un requisito **cancellato** sotto un test
> ancora vivo.

#### Scenario: un URL http(s) si salva e si rilegge

- **GIVEN** una card
- **WHEN** le si assegna `outputUrl` = `http://localhost:5173/preview`
- **THEN** il valore torna identico dalla lettura della card

#### Scenario: uno schema diverso da http(s) viene rifiutato

- **GIVEN** una card
- **WHEN** le si assegna `file:///etc/passwd`, `javascript:alert(1)`, `ftp://x`
  o una stringa che non è un URL
- **THEN** la scrittura fallisce e l'errore nomina http(s)

#### Scenario: la stringa vuota cancella l'anteprima

- **GIVEN** una card con un `outputUrl` impostato
- **WHEN** le si assegna la stringa vuota
- **THEN** il campo torna nullo

### Requirement: KANBAN-10 — Ripresa del dispatch al riavvio del server

Un riavvio del server (deploy, hot-reload, crash) SHALL essere trasparente per i task in
lavorazione: un task `in_progress` con chip `working` e un topic ancora esistente SHALL
essere **ripreso sulla stessa sessione** (stesso topic, stesso worktree, conversazione
CLI ripresa via `--resume`) con un nudge di continuazione lean — MAI un release+re-claim
che crea un topic e un worktree nuovi e fa ripartire l'agent da zero (stesso principio
del post-timeout in KANBAN-07, esteso al riavvio). La ripresa SHALL lasciare un commento
di sistema nel thread e NON SHALL consumare un tentativo del retry-cap: il riavvio non è
mai colpa dell'agent.

Il requeue da zero (release + ritorno in `todo` con rollback del tentativo) resta SOLO
per gli orfani che non hanno una sessione da riprendere: binding assente (crash tra
claim e bind), topic morto (ripulito durante il downtime), chip `starting` (kickoff mai
partito). Con l'interruttore globale `auto_dispatch` spento nessuna ripresa SHALL
avvenire: l'orfano torna in `todo` senza chip (su una board che non dispatcha un chip
`queued` non deve strandare). La riconciliazione SHALL essere idempotente sotto il poll
periodico: un turno già ripreso non viene mai raddoppiato.

#### Scenario: riavvio con agent al lavoro → riprende, non riparte
- **GIVEN** un task `in_progress` chip `working` legato a un topic esistente, board con auto-dispatch attivo
- **WHEN** il server riparte e la riconciliazione gira
- **THEN** il task resta `in_progress` legato allo STESSO topic e un turno di continuazione parte sulla stessa sessione
- **AND** i tentativi non aumentano e nel thread compare un commento di sistema sul riavvio

#### Scenario: orfano senza sessione riprendibile → requeue senza consumare tentativi
- **GIVEN** un task `in_progress` mid-dispatch il cui topic non esiste più (o mai legato)
- **WHEN** la riconciliazione gira
- **THEN** il task torna in `todo` senza binding e il tentativo interrotto è rimborsato

#### Scenario: topic archived counts as gone
- **GIVEN** un task in `todo` legato a un topic con `archived=1`
- **WHEN** la riconciliazione (boot o poll) gira
- **THEN** il binding è azzerato come per un topic cancellato, e il task torna dispatchabile

#### Scenario: auto-dispatch spento durante il downtime
- **GIVEN** un task `in_progress` chip `working` e l'interruttore globale spento
- **WHEN** la riconciliazione gira
- **THEN** il task torna in `todo` senza chip di dispatch e nessun agent riparte

#### Scenario: poll di riconciliazione non raddoppia i turni
- **GIVEN** un task appena ripreso con il turno ancora in corso
- **WHEN** la riconciliazione periodica rigira
- **THEN** nessun secondo turno parte per quel task

### Requirement: KANBAN-11 — Le rivendicazioni di un rapporto di consegna SI VERIFICANO

Un audit di tutti i task `done` raggiungibili (2026-08-25) ha trovato **14 carte
chiuse senza che il lavoro esistesse**, con una firma che si ripete: migration
"rinumerate" su slot occupati da altre feature, commit di consegna che rispondono
`fatal: bad object`, e verifiche indipendenti che confermano nel dettaglio cose
che non ci sono. La causa non è che l'agente non abbia lavorato: è che **nessun
punto del flusso apre un file per controllare**.

Il sistema DEVE poter verificare meccanicamente le rivendicazioni contenute in un
rapporto di consegna, senza esprimere giudizi sulla qualità del lavoro:

1. ogni sha citato DEVE risolvere a un commit esistente in un qualsiasi ref;
2. ogni migration citata DEVE esistere, e il suo contenuto DEVE nominare almeno
   uno dei simboli che il rapporto dichiara di aver scritto — il solo numero non
   basta, perché lo slot può appartenere a un'altra feature;
3. ogni percorso citato DEVE esistere, e una riga citata (`file:riga`) DEVE
   contenere almeno uno dei simboli dichiarati;
4. almeno uno dei simboli dichiarati DEVE comparire in un commit di tutta la
   storia (`git log --all -S`);
5. ogni card citata (`card <id8>`, `task <id8>`) DEVE esistere sulla board: un
   rinvio a una card inesistente non è una citazione, è un lavoro perso.

I repository in cui cercare DEVONO comprendere quello di ogni riga `dir:` della
descrizione della card, anche se non è un progetto né ha un worktree registrato.
Quando il ramo consegnato non porta diff, il mandato del revisore DEVE nominare
quelle cartelle.

Un rapporto che non cita **niente di verificabile** NON DEVE essere trattato come
un rapporto che ha superato i controlli: "niente da controllare" e "controllato e
a posto" sono fatti diversi, e confonderli è il modo in cui un cancello diventa
decorazione.

I controlli NON DEVONO esprimersi su completezza, qualità o significato dei test.
Rispondono a una domanda sola: **l'evidenza che il rapporto cita esiste?**

I controlli catturano le carte che hanno MENTITO sull'evidenza. NON catturano
una carta chiusa su un'intenzione (un piano approvato, una sonda armata e mai
letta), perché lì non c'è niente da cercare. Quella metà della firma richiede
uno strumento diverso, e fingere il contrario qui sarebbe la terza forma del
difetto: una verifica che conferma ciò che non ha esaminato.

> Nota sul banco: la barra di questo requisito non è un esempio inventato. I
> rapporti storici delle carte riaperte sono conservati in
> `tests/fixtures/delivery-reports-reopened.json`, testualmente come furono
> scritti. Delle 14 carte riaperte, **sette** hanno nel thread una
> rivendicazione di consegna (uno sha, o un numero di migration): quelle sono
> il banco, e vanno bocciate tutte e sette. Le altre sette ne restano fuori con
> una ragione dichiarata, non perché assolte. Un primo giro allargava il banco
> a chiunque nominasse un percorso e arrivava a «13 su 13»: sembrava più forte
> e valeva meno, perché due di quelle carte venivano bocciate per ragioni che
> non le riguardavano.

#### Scenario: le rivendicazioni si verificano nel repository della card, non in quello del server

- **GIVEN** una card di un altro progetto, oppure una card il cui rapporto cita
  un file che esiste solo sul ramo di consegna
- **WHEN** il rapporto viene verificato
- **THEN** i controlli interrogano il worktree dell'agente (o, se manca, il
  repository del progetto della board), e non il checkout del server
- **AND** un file presente sul ramo o un commit presente in quel repository
  NON producono rilievi

#### Scenario: un commit citato che non esiste viene rilevato

- **GIVEN** un rapporto che dichiara "Fatto (commit 6dc39750)"
- **AND** quello sha non risolve in nessun ref del repository
- **WHEN** il rapporto viene verificato
- **THEN** il rilievo nomina lo sha e dice che non esiste

#### Scenario: una migration esistente ma di un'altra feature viene rilevata

- **GIVEN** un rapporto che dichiara "migration rinumerata 054→055" insieme a un
  simbolo che afferma di aver introdotto
- **AND** `055-*.sql` esiste ma non nomina quel simbolo
- **WHEN** il rapporto viene verificato
- **THEN** il rilievo dice che lo slot è occupato da un'altra feature

#### Scenario: un simbolo mai comparso in nessun commit viene rilevato

- **GIVEN** un rapporto che dichiara di aver introdotto uno o più simboli
- **AND** nessuno di essi compare in un commit di tutta la storia
- **WHEN** il rapporto viene verificato
- **THEN** il rilievo dice che nessun simbolo dichiarato è mai stato scritto

#### Scenario: un nome che git non traccia non è per forza un file mancante

- **GIVEN** un rapporto che nomina un elenco di sole estensioni (`.md/.txt/.js`,
  anche doppie come `.test.ts/.test.tsx`),
  un file degli agenti sotto `~/.claude` (`MEMORY.md`) o un file che il
  `.gitignore` del repo nomina per intero (`CLAUDE.md`)
- **WHEN** il rapporto viene verificato
- **THEN** non viene prodotto nessun rilievo sul file
- **AND** un file inventato resta segnalato, anche sotto una regola ignore con
  caratteri jolly (`docs/*`), salvo due casi: il suo nome esiste gia' sotto
  `~/.claude` (citato senza `~/` né `/` iniziale), oppure il `.gitignore` lo
  nomina per intero e la cartella citata esiste

#### Scenario: un rapporto senza rivendicazioni non passa in silenzio

- **GIVEN** un rapporto che dice soltanto "Fatto, tutto verde"
- **WHEN** il rapporto viene verificato
- **THEN** il rilievo dichiara che non c'era niente da verificare

#### Scenario: una consegna onesta non viene accusata

- **GIVEN** un rapporto che cita un commit esistente, un file esistente e un
  simbolo presente nella storia
- **WHEN** il rapporto viene verificato
- **THEN** non viene prodotto nessun rilievo

#### Scenario: SHA trovati nei repo nominati o noti non accusano una consegna

- **GIVEN** un rapporto che cita un commit presente in un repo diverso dal worktree
  della card, attraverso un percorso assoluto, con `~` o relativo alla home
- **AND** il server conosce anche i percorsi dei progetti registrati
- **AND** il rapporto cita esadecimali preceduti da `run`, `cron`, `id`, `card` o
  `task`, oltre a SHA preceduti esplicitamente da `commit` o `sha`
- **WHEN** il rapporto viene verificato
- **THEN** il controllo cerca fino a 20 root Git con `git cat-file -e` e un timeout
  di 1500 ms per lookup
- **AND** un commit trovato in uno di quei repo non produce un rilievo
- **AND** gli ID di run, cron, card e task non diventano claim di commit
- **AND** uno SHA inventato resta segnalato e il rilievo nomina i repo cercati
- **AND** un lookup incompleto o il superamento del limite non produce un falso
  rilievo

#### Scenario: la cartella della card non è un repo git

- **GIVEN** una card la cui cartella git dice con certezza non essere un
  repository, e senza alcun `.git` sopra di sé
- **AND** un rapporto che cita un commit presente in un altro repo, e file dentro
  la cartella della card
- **WHEN** il rapporto viene verificato
- **THEN** non viene prodotto nessun rilievo sullo sha
- **AND** uno SHA inventato resta segnalato: come inesistente se gli altri repo
  cercati hanno tutti risposto di no, come non verificabile se non ce n'era
  nessuno o se git non ha risposto

#### Scenario: un commit unito in squash non è «fuori da main»

- **GIVEN** un rapporto che cita un commit di un altro repo, unito in squash,
  quindi non antenato del suo ramo principale
- **WHEN** il rapporto viene verificato
- **THEN** il rilievo `sha-off-main` non viene prodotto se il ramo principale ne
  contiene già le modifiche, o se una PR unita del suo ramo contiene il commit
- **AND** un commit che nessuna delle due prove trova resta segnalato
- **AND** se git o GitHub non sanno rispondere non parte nessun rilievo

#### Scenario: una consegna che nega il land per un commit assente da origin/main viene notata all'ingresso in review

- **GIVEN** un rapporto di consegna che scrive "già su main" o "nessun commit
  nuovo" per il commit di consegna del ramo
- **AND** `origin/main` non contiene quel commit, e il ramo porta commit propri
- **WHEN** il task entra in `review` (riuso di `falseMainClaims`, lo stesso
  controllo del ripasso a orario, nessun secondo rilevatore)
- **THEN** la card riceve una nota di sistema che nomina il numero di commit e
  di file che il ramo porta
- **AND** l'approvazione resta possibile comunque: la nota è informativa, non
  un blocco

#### Scenario: una consegna che nega il land per un commit presente su origin/main non viene notata

- **GIVEN** lo stesso rapporto, ma il commit di consegna è già un antenato di
  `origin/main`
- **WHEN** il task entra in `review`
- **THEN** nessuna nota di sistema viene prodotta

### Requirement: KANBAN-12 — La topbar della board ha UNA linea in meno e UNA porta sola

Tre vincoli sulla barra in cima alla board Kanban. Due sono **rimozioni**, ed è
per questo che hanno bisogno di un test: una rimozione è la cosa più facile da
reintrodurre per sbaglio, perché niente, nel codice, dice che era voluta.

1. **Sotto la barra non c'è nessuna linea.** Né sull'elemento della toolbar né
   sul contenitore che la avvolge: le strisce che compaiono sotto (filtri
   attivi, banda d'errore) portano già il proprio bordo, e una riga in più qui
   ne disegnava due attaccate.
2. **Una sola porta alle impostazioni**, il ⚙ a destra. Il menu ▾ accanto al
   titolo era un secondo ingresso alle stesse impostazioni, e teneva una copia
   PROPRIA dello stato dell'auto-dispatch: restava indietro quando l'altro
   pannello lo cambiava. Due tasti per la stessa domanda, e due risposte
   diverse. La rimozione è sicura solo perché il pannello del ⚙ contiene già
   quel blocco (`GlobalCapControl`) su ogni board, anche quella generale.
3. **I suggerimenti progetto stanno dentro il selettore progetto**, in un
   componente solo (`ProjectFilterPicker.tsx`), con un fondino dichiarato in
   **entrambi** i temi e chip di misura uniforme, dichiarata una volta sola.

> Nota su come si verifica: `KanbanBoardPane` non si monta sotto `bun test`
> (store, layout, API, una dozzina di hook), quindi i vincoli si leggono sulla
> struttura del sorgente — il metodo di casa, lo stesso di
> `slashCommandRouting.test.ts` e `kanbanChipMetrics.test.ts`. Il test ignora i
> commenti: due criteri su tre sono rimozioni, e la nota che RACCONTA una
> rimozione nomina per forza la cosa rimossa. Un test che vietasse il carattere
> `▾` nel sorgente grezzo accuserebbe proprio la documentazione che protegge il
> criterio.

#### Scenario: la barra riguadagna un bordo inferiore

- **GIVEN** l'elemento `board-toolbar`, o il contenitore che lo avvolge
- **WHEN** vi compare una classe `border-b` (o un bordo scritto a mano)
- **THEN** il vincolo è violato e il test è rosso

#### Scenario: compare un secondo ingresso alle impostazioni

- **GIVEN** la barra della board
- **WHEN** più di un elemento cambia lo stato del pannello impostazioni
- **THEN** il vincolo è violato

> Nota: le chiamate `onClose` non contano — chiudere non è una porta, e ce n'è
> una per ciascuno dei due pannelli possibili.

#### Scenario: il fondino del selettore esiste in un tema solo

- **GIVEN** la superficie sollevata del `ProjectFilterPicker`
- **WHEN** è dichiarata solo `bg-white/N` senza la metà `bg-black/N`
- **THEN** il vincolo è violato: nel tema chiaro sarebbe bianco su bianco

#### Scenario: i chip tornano a misura variabile

- **GIVEN** le larghezze massime dichiarate in `ProjectFilterPicker.tsx`
- **WHEN** sono zero, oppure sono più di una e diverse fra loro
- **THEN** il vincolo è violato

#### Scenario: ogni controllo della barra è alto uguale

- **GIVEN** la barra aperta a 1440 e a 390 px con il mouse, con i suoi controlli disegnati
- **WHEN** si leggono nel DOM le bounding box di ognuno
- **THEN** sono tutte alte 24 px (±1) e hanno lo stesso bordo superiore

#### Scenario: col dito ogni controllo della barra è alto 44

- **GIVEN** la barra su un telefono (390x844, puntatore grossolano)
- **WHEN** si leggono nel DOM le bounding box di ognuno
- **THEN** sono tutte alte almeno 44 px, campo di ricerca compreso

> MODIFICATO il 05/10/2026, su richiesta dell'utente: «la barra di ricerca è
> troppo piccola nella Kanban». L'altezza resta UNA dichiarazione
> (`TOOLBAR_CONTROL_H`), ma con due valori: 24 px con il mouse, 44 px sotto un
> dito. Il bersaglio segue il puntatore, non la larghezza: una finestra desktop
> stretta tiene la riga compatta. Misurato prima: sul telefono il campo era alto
> 24 px con dentro testo a 16 px, e i 44 px proiettati da `.tap-expand` non
> stavano nella riga da 36 (vedi KANBAN-MOBILE-01).

> Quarto vincolo, aggiunto dopo la misura: metà riga stava già a 24 px
> (`filterFieldClass`), l'altra metà lasciava decidere il padding — 20 px per i
> due bottoni progetto/tutti e per «Missioni», 22 px per i glifi archivio e
> impostazioni. Niente si sovrapponeva e niente sporgeva, quindi i test che
> misurano la RIGA restavano verdi: la riga era una sola e alta 36 px, ma le
> cose dentro non erano d'accordo fra loro. L'altezza è ora dichiarata una volta
> (`TOOLBAR_CONTROL_H` in `Board/constants.ts`) e indossata da tutti; a
> misurarla è `tests/e2e/board-topbar-height.spec.ts`, sulle box rese, perché un
> test che leggesse la classe passerebbe su un controllo che porta il token e
> viene stirato dal proprio padding.

### Requirement: KANBAN-13 — Il fan-out apre N strade sullo stesso task, e nessuna delle N è privilegiata

Quando la board lo chiede, il sistema SHALL far partire fino a `MAX_FANOUT`
tentativi PARALLELI sullo stesso task, ciascuno con il proprio worktree e la
propria chat, e tutti sulla stessa card. Un tentativo è un'ALTERNATIVA, non un
pezzo: sono mutuamente esclusivi, e per questo non sono dei sottotask — una
checklist va completata tutta, e renderebbe il task non approvabile per
costruzione.

Tutti i tentativi di un fan-out SHALL girare sullo STESSO modello. Variarlo
renderebbe il confronto un esperimento su due variabili insieme: il fan-out
confronta STRADE, non fornitori.

Il contratto di un tentativo SHALL vietargli di scrivere sul filo condiviso e di
muovere lo stato della card, e il divieto SHALL essere scritto nel suo primo
messaggio. Il contratto normale e quello del fan-out sono opposti, e due
contratti nello stesso prompt fanno scegliere al modello quello che gli pare.

Mentre un tentativo è vivo, il filo e lo stato della card SHALL essere CHIUSI
anche agli agenti, e il rifiuto SHALL dire perché.

Il fan-out NON SHALL partire quando manca ciò che gli serve — nessun registro
dei tentativi, nessuna creazione di worktree — e in quel caso il dispatch SHALL
comportarsi ESATTAMENTE come un lancio singolo. Su una board che lavora IN
PLACE, il fan-out SHALL essere rifiutato e la card SHALL dirlo.

Quando il tetto di concorrenza STRINGE un fan-out senza azzerarlo, il sistema
SHALL dichiarare i due numeri: quanti erano chiesti, quanti ne partono, e quale
tetto ha deciso.

Un giro nuovo SHALL potare worktree e chat del giro precedente PRIMA di aprirne
altri.

La fotografia di un tentativo SHALL essere scattata SEMPRE, fallimento e timeout
compresi: un turno andato in timeout può aver committato lavoro buono.

Quando NESSUN tentativo ha prodotto un commit, il fan-out SHALL essere raccolto
per intero e la card SHALL tornare in coda dicendo che nessuno ha prodotto
modifiche committate — non SHALL arrivare in review.

#### Scenario: un ospite senza registro dei tentativi
- **GIVEN** un host senza il registro dei tentativi o senza creazione di worktree
- **THEN** SHALL partire un agente solo, e il comportamento SHALL essere quello
  di prima byte per byte

#### Scenario: una board in place
- **GIVEN** una board che non usa worktree e un fan-out maggiore di uno
- **THEN** SHALL partire un agente solo, e la card SHALL portarne la nota

#### Scenario: la card è chiusa mentre si corre
- **GIVEN** un tentativo ancora in corsa
- **WHEN** un agente prova a commentare o a muovere lo stato
- **THEN** SHALL essere rifiutato, e il rifiuto SHALL nominare il fan-out vivo

#### Scenario: nessuno ha committato
- **GIVEN** un fan-out i cui tentativi finiscono tutti senza un commit
- **THEN** i worktree e le chat SHALL essere raccolti
- **AND** la card SHALL tornare in coda, non in review

### Requirement: KANBAN-14 — Il vincitore lo sceglie una persona, e la scelta è definitiva

La scelta fra i tentativi SHALL essere UMANA. Il confronto che il sistema
presenta SHALL essere senza punteggio, senza «consigliato» e senza vincitore
suggerito: ordinare per righe cambiate o per velocità darebbe a un numero
l'autorità di un giudizio di merito.

Un tentativo SHALL vivere in uno di cinque stati — `running`, `delivered`,
`failed`, `selected`, `discarded` — e SHALL passare da `running` a `delivered` o
`failed` alla fine del turno, e da lì a `selected` o `discarded` per mano di chi
sceglie.

`selected` e `discarded` SHALL essere TERMINALI: un turno zombie che si sveglia
dopo la decisione NON SHALL poterne riscrivere l'esito, altrimenti il fan-out si
riaprirebbe dopo che una persona ha già deciso.

Scegliere SHALL essere una transazione sola: un vincitore e tutti gli altri
scartati insieme. Una seconda scelta SHALL poter ribaltare la prima, e in nessun
istante SHALL esistere due vincitori.

Scegliere SHALL essere RIFIUTATO mentre un tentativo lavora ancora, su un
tentativo che non è mai partito, e su un tentativo che appartiene a un'altra
card.

Ai perdenti SHALL essere tolto il worktree e archiviata la chat: restano la loro
riga e la loro fotografia, non le loro risorse.

#### Scenario: il confronto non consiglia
- **GIVEN** più tentativi conclusi
- **THEN** il testo del confronto NON SHALL contenere un punteggio, un
  «consigliato», un «migliore» o un «vincitore»

#### Scenario: uno zombie dopo la decisione
- **GIVEN** un tentativo già scelto o già scartato
- **WHEN** il suo turno prova a chiudersi
- **THEN** lo stato SHALL restare quello deciso

#### Scenario: si sceglie a corsa finita
- **GIVEN** un tentativo ancora in corsa
- **THEN** la scelta SHALL essere rifiutata

### Requirement: KANBAN-15 — Prima della review i comandi girano, e un rosso che non ha misurato niente non è un rosso

Una board SHALL poter dichiarare fino a `MAX_CHECKS` comandi che una consegna
deve far passare prima di entrare in review. I comandi SHALL essere DICHIARATI da
una persona nelle impostazioni della board: nessun default SHALL essere dedotto
dal progetto. SHALL girare nel worktree DELLA CONSEGNA, in sequenza e
nell'ordine dichiarato, e SHALL fermarsi al primo rosso.

Una riga dichiarata può essere un check di EVIDENZA invece di un comando: le righe
`github-ci:e2e` (`E2E_CI_CHECK`) e `github-ci:unit` (`UNIT_CI_CHECK`). Quelle righe
NON SHALL essere passate a una shell, SHALL essere misurate DOPO tutti i comandi,
qualunque sia la loro posizione nell'elenco, e solo se sono tutti verdi, secondo
KANBAN-84. Il loro esito entra nel verdetto come quello di un comando: il «non
misurato» è `unknown`, il rosso è `fail`, e un elenco di esiti che non ne contiene
una è più corto dei comandi dichiarati.

Quando al worktree mancano le dipendenze, il sistema SHALL installarle PRIMA dei
comandi dichiarati. Senza, i cancelli morivano su un'uscita 127 indistinguibile
da un rosso vero — otto task in un giorno, il 13/08/2026.

Il verdetto SHALL avere TRE valori e mai due: `pass`, `fail`, `unknown`. Un
comando SCADUTO, uno che NON È PARTITO, e un elenco di esiti più corto dei
comandi dichiarati SHALL dare `unknown`. Misurato il 18/08/2026 sul database
vivo: sei card su quindici marcate `fail` erano soltanto scadute — il 40% dei
rossi accusava il codice per un guasto della macchina.

Un rosso VERO accanto a uno scaduto SHALL restare `fail`: il dubbio non
cancella una prova.

Il cancello NON SHALL vivere dentro la richiesta HTTP. Una suite può durare più
del tempo che una socket resta aperta, e quando quel tempo scadeva lo stato
restava «in corso» per sempre. Mentre i comandi girano la richiesta SHALL
rispondere «in corso» con un codice proprio, e la card SHALL restare dov'era.
Un rosso SHALL rifiutare la transizione con un codice proprio, e la card SHALL
tornare all'agente.

Le corse SHALL essere condivise per chiave: N richieste sullo stesso task
producono UN giro di comandi. Un commit diverso SHALL far rimisurare. Una corsa
che esplode SHALL liberare la chiave invece di avvelenare la successiva. Il
numero di corse simultanee SHALL avere un tetto, e il default SHALL essere UNO:
il 18/08/2026 sei barre in parallelo hanno portato il carico a 78,83 su dodici
core.

Il tetto conta le corse che eseguono COMANDI. Una corsa che, finiti i comandi,
aspetta soltanto la rete SHALL restituire il suo posto: la prima corsa in coda
SHALL partire subito, e la corsa restituita NON SHALL contare fra le corse che il
dispatcher somma al carico. SHALL restare viva per tutto il resto: le richieste
sulla sua chiave rispondono «in corso», e chi aspetta il suo verdetto lo riceve.

Il verdetto SHALL sopravvivere alla richiesta che l'ha chiesto per una finestra
dichiarata.

Il tetto di tempo di un comando SHALL contare dal momento in cui il comando
PARTE, non da quando è stato lanciato: i comandi passano da `scripts/slot.ts`,
che prima aspetta uno slot libero della macchina (core/4), e quell'attesa non
è tempo del comando. Fino al 05/09/2026 il board la contava: sotto una flotta
la sola coda superava i dieci minuti, `test:unit` veniva ucciso mentre ancora
aspettava di partire, e la card leggeva «timeout» di una suite che non aveva
eseguito un test. `slot.ts` SHALL scrivere su stderr una riga riconoscibile
quando ottiene lo slot, con i secondi di coda; il runner dei check SHALL
leggere stderr man mano e da quella riga far ripartire il tetto; il commento
sulla card SHALL dire il tempo di esecuzione e, a parte, quello di coda.

Il semaforo dei cancelli NON SHALL spegnersi per i check della board. I comandi
girano con `CI=1` (Playwright lo legge), e `CI` senza un conteggio esplicito
spegneva il semaforo: il 15/09/2026 due `test:unit:shards` di due card hanno
girato affiancati per 741 e 744 secondi, entrambi «0 s in coda». Il runner dei
check SHALL quindi passare il numero di slot in modo esplicito (quello
dell'ambiente del server se c'è, altrimenti il default della macchina), e un
valore esplicito, `0` compreso, SHALL arrivare intatto.

Un comando NUOVO NON SHALL partire con la memoria libera sotto il pavimento
(`DISPATCH_MEM_FLOOR_NATIVE_GB`, 6 GB). Nessun freno davanti a un check leggeva
la memoria, e l'ammissione non ne vede il costo: la card entra a memoria libera
e consegna decine di minuti dopo un albero unit da 4-11 GB. Il comando SHALL
aspettare PRIMA di partire, e l'attesa NON SHALL consumare il suo tetto. La
memoria SHALL essere la lettura più bassa della finestra di 2 minuti di KANBAN-75,
non l'istante: il 15/09/2026 typecheck, lint e deadcode sono partiti ciascuno alla
prima lettura sopra 6 GB (5,0-6,0 prima), e quattro comandi di consegne diverse
sono partiti sullo stesso giro. Il comando SHALL quindi aspettare anche:
- lo swap sostenuto (KANBAN-75), SENZA fallire aperto finché dura: un giro ripartito
  dopo un'interruzione non deve ripartire dentro lo swap che l'ha interrotto;
- 120 secondi dalla partenza di un comando di un ALTRO giro ancora vivo: un rilascio
  per finestra, fra i giri; il comando successivo dello stesso giro non aspetta il
  suo predecessore, che è finito, ma cede il turno a un giro che aspettava già da
  prima (altrimenti un giro di tre comandi si riprende il rilascio a ogni uscita e
  l'altro aspetta tutta la sua fase locale).
Non c'è un prezzo per comando: con la suite unit letta dalla CI della PR
(`github-ci:unit`, KANBAN-84) nessun comando di consegna di topics-app supera 1 GB
(tsc 460 MB, build vite 316 MB, misurati il 15/09), e la riga è il pavimento. SHALL
fallire aperto solo sulla memoria, e mai sopra 3 di carico per core
(KANBAN-CHECKS-LOAD-01): un giro aspetta al massimo 30 minuti IN TOTALE,
poi i comandi rimasti partono comunque, mai con lo swap sostenuto; una memoria che
non si misura (fuori da macOS) non fa aspettare. Il rilascio dopo un'attesa SHALL
comparire nel log con i secondi aspettati, e ogni cambio di motivo di attesa una volta.

Con lo swap sostenuto (KANBAN-75) il server SHALL interrompere DA SOLO il giro di
check più giovane fra quelli di una card il cui albero tiene almeno 1 GB, al massimo
uno ogni 120 secondi e al massimo 2 volte per consegna (`taskId@commit`): dopo la
seconda il giro va fino in fondo, e un commit nuovo è una consegna nuova. Risposta
del proprietario (15/09/2026): lo fa Topics da solo, interrotto e mai rosso, e
riparte da solo. Un albero sotto 1 GB (tsc, build vite, rail statici) NON SHALL
essere interrotto: non restituisce niente e costa un giro. Il comando ucciso NON
SHALL diventare un esito: il giro SHALL lanciare l'interruzione con motivo `swap`
prima di registrarlo, nessun comando successivo SHALL partire, nessun verdetto,
nessun picco di memoria della card. La consegna SHALL rispondere 202
`review_checks_running`, SHALL restare ricordata dal server, e il server SHALL
riemetterla da solo quando la corsa è finita, senza riallineare di nuovo il ramo
(la ripartenza è la stessa consegna: due `git merge main` nello stesso worktree si
contendono `index.lock`). La card SHALL ricevere un commento di servizio per ogni
interruzione, con swap-in, debito di memoria, il comando e i GB del suo albero, e
che è l'interruzione N di 2. Un verdetto registrato SHALL azzerare il conto delle
interruzioni della card.

Uno spegnimento del server SHALL portarsi via gli alberi dei check in corso, e
NON SHALL scriverne un verdetto. `slot.ts` lancia il comando in un gruppo di
processi suo, e al riavvio l'albero restava vivo figlio di pid 1 mentre il
server nuovo rilanciava i check delle stesse card: il 15/09/2026 alle 02:04
quattro alberi unit vivi insieme, due orfani. Un comando ucciso dallo
spegnimento non ha misurato niente: il giro SHALL interrompersi senza esito e
nessun comando successivo SHALL partire. «Senza esito» NON è «nessun check»: il
cancello lo riportava come `null`, la stessa parola di una board senza comandi,
e la consegna passava in review con i check ancora «in corso» a ogni reload del
watcher. La consegna in attesa di quel giro SHALL rispondere come una gamba
ancora in volo (202 `review_checks_running`), NON con un errore, e la card NON
SHALL muoversi. L'agente non SHALL ritentare: il client (`update_task`) ha
già risposto, la consegna è ricordata dal server, e dopo il riavvio un giro nuovo
la rimisura. Un 503 arrivava invece all'agente come errore, e l'agente richiamava
subito dentro il server morto. Una consegna che arriva mentre il server si sta
spegnendo SHALL aspettare la sua gamba prima della stessa risposta, senza
riallineare il ramo.

#### Scenario: con CI il semaforo resta acceso
- **GIVEN** due check della board sullo stesso cancello, con `CI=1` e nessun conteggio nell'ambiente del server
- **THEN** SHALL girare uno dopo l'altro, e uno dei due SHALL riportare il tempo di coda

#### Scenario: sotto il pavimento di memoria il comando aspetta
- **GIVEN** memoria libera sotto il pavimento per 1,5 s e un tetto di 1 s
- **THEN** il comando SHALL partire solo dopo, e finire verde e non scaduto
- **AND** con la memoria sempre sotto, il giro SHALL aspettare il suo limite UNA volta e poi far partire tutti i comandi

#### Scenario: una lettura sola non rilascia un comando
- **GIVEN** due minuti a 5,2 GB e poi una lettura a 6,0
- **THEN** il comando NON SHALL partire su quella lettura, e SHALL partire quando la finestra intera sta sopra il pavimento, con la riga di log del rilascio

#### Scenario: un rilascio per finestra fra i giri
- **GIVEN** due giri che aspettano con 11 GB nella finestra
- **THEN** parte un comando solo, e l'altro parte quando il primo finisce o 120 s dopo il suo rilascio, anche se il primo giro ha altri comandi dietro

#### Scenario: molte pagine rilette contano da sole, se il debito non cala
- **GIVEN** 60 secondi di campioni con 956 pagine rilette al secondo e il debito a +0,4 GB al minuto
- **THEN** il verdetto SHALL essere swap sostenuto
- **AND** con 199 pagine al secondo e il debito fermo SHALL restare calmo
- **AND** con 718 pagine al secondo e il debito a -0,4 GB al minuto, cioè un recupero, SHALL restare calmo

#### Scenario: lo swap sostenuto vince sul fallire aperto
- **GIVEN** un limite di 5 minuti, 5 GB per tutto il tempo e lo swap sostenuto dal minuto 4 al minuto 9
- **THEN** niente parte prima del minuto 9, e al minuto 9 il comando parte comunque con la riga «starts anyway»

#### Scenario: il freno sotto swap interrompe il giro più giovane
- **GIVEN** tre giri con alberi da 8 GB, 2 GB e 0,4 GB, partiti in quest'ordine, e lo swap sostenuto
- **THEN** SHALL essere ucciso il giro da 2 GB, con il commento «Check interrotti, non rossi» e «Interruzione 1 di 2»
- **AND** 60 s dopo non si uccide niente, 121 s dopo il giro da 8 GB
- **AND** una consegna interrotta due volte va fino in fondo, e un commit nuovo conta di nuovo

#### Scenario: il giro interrotto per swap riparte da solo e non è rosso
- **GIVEN** una consegna con un check `sleep 120` in corso e il freno che ne uccide l'albero
- **THEN** la gamba SHALL rispondere 202, nessun commento «ROSSI» o «Consegna fermata» SHALL comparire, e senza altre gambe del client il server SHALL rifare il giro e portare la card in review
- **AND** il ramo SHALL essere riallineato una volta sola

#### Scenario: lo spegnimento non inventa un rosso
- **GIVEN** un check in corso e un secondo in attesa
- **WHEN** il server si spegne
- **THEN** l'albero del primo SHALL essere ucciso, il secondo NON SHALL partire, e il giro SHALL finire senza verdetto

#### Scenario: lo spegnimento non manda in review una consegna senza check
- **GIVEN** una card in lavorazione che consegna con `PATCH status=review`, e la sua gamba in volo su un check `sleep 120` (oppure su un giro fermo nell'attesa di memoria)
- **WHEN** il server ferma i check
- **THEN** la risposta SHALL essere 202 `review_checks_running`, la stessa di una gamba in volo, e la card SHALL restare `in_progress`
- **AND** una consegna che arriva prima dell'uscita SHALL aspettare la sua gamba prima della stessa risposta, senza riallineare il ramo

#### Scenario: il riavvio dopo la risposta a update_task
- **GIVEN** una consegna con i check in corso, già risposta dal client MCP `update_task`
- **WHEN** il server ferma i check e ne parte uno nuovo
- **THEN** il server nuovo SHALL rifare il giro e portare la card in `review`

#### Scenario: la coda per lo slot non consuma il tetto
- **GIVEN** un comando che aspetta 1,5 s uno slot, stampa la riga di `slot.ts` e poi lavora 1,5 s, sotto un tetto di 2 s
- **THEN** il comando SHALL finire verde, non ucciso, e l'esito SHALL riportare il tempo di coda

#### Scenario: senza la riga il tetto conta dal lancio
- **GIVEN** lo stesso comando senza la riga di `slot.ts`
- **THEN** SHALL essere ucciso al tetto, come prima

Il tetto SHALL seguire anche un rallentamento che il comando DICHIARA prima di
cominciare. Sotto carico il runner della suite unit dimezza gli shard (4 → 2)
perché aggiungere processi a una macchina già piena li rallenta tutti: la stessa
suite ci mette circa il doppio, e quel doppio è la decisione, non un guasto. Il
comando SHALL poter scrivere su stderr una riga riconoscibile col fattore di
rallentamento; il runner dei check SHALL moltiplicare il tetto per quel fattore,
UNA volta, con un massimo dichiarato; il commento sulla card SHALL nominare il
piano ridotto, così che un verde da mezz'ora non sembri un tetto mai applicato.
Misurato sulla card `40dc7674` il 05/09/2026: verde in 7m59s a 4 shard, oltre i
20 minuti del tetto fisso a 2 shard con la flotta attiva, e una consegna
corretta rifiutata tre volte per una ragione che col suo codice non c'entrava.

Il massimo SHALL restare: oltre quello il comando non è lento, è appeso.

#### Scenario: il rallentamento dichiarato allunga il tetto
- **GIVEN** un comando che dichiara la riga di rallentamento e poi lavora più del tetto base
- **THEN** SHALL finire verde, e l'esito SHALL riportare il fattore dichiarato

#### Scenario: nessuna dichiarazione, nessuno sconto
- **GIVEN** lo stesso comando senza quella riga
- **THEN** SHALL essere ucciso al tetto base

Sulla card SHALL essere scritto lo stato, gli esiti parziali e il commit
misurato. Il commento del VERDE SHALL essere una riga sola e di specie servizio:
l'elenco completo su ogni consegna verde erano 92 copie identiche in sette
giorni. Il commento del ROSSO SHALL essere per esteso e di specie ordinaria — è
la sola cosa che l'agente deve leggere.

Il progresso SHALL essere «fatti su totale» fin dal primo istante, e numeri
incoerenti SHALL essere scartati invece che mostrati.

Una configurazione illeggibile SHALL spegnere il cancello, non sollevare un
errore.

#### Scenario: mentre i comandi girano, la chat dell'agente lo dice
- **GIVEN** una consegna a cui il cancello ha risposto «in corso» e un tool `update_task` ancora aperto nel turno dell'agente
- **WHEN** il client richiama e il cancello risponde di nuovo «in corso»
- **THEN** il tool in corso SHALL mostrare quanti comandi sono passati, quale gira, quali aspettano e da quanto, e SHALL dire che l'attesa è del cancello e non dell'agente
- **AND** in coda dietro un'altra card SHALL dirlo, senza inventare un comando in corso

#### Scenario: un comando che non è mai partito
- **GIVEN** un worktree in cui un comando non può nemmeno avviarsi
- **THEN** l'esito SHALL essere `unknown`, non `fail`
- **AND** il testo SHALL dire che non è partito, e NON SHALL parlare di tempo massimo

#### Scenario: dieci richieste sullo stesso task
- **GIVEN** dieci richieste concorrenti sulla stessa chiave
- **THEN** SHALL girare un solo giro di comandi

#### Scenario: la riga di evidenza non va a una shell e viene dopo i comandi
- **GIVEN** una board che dichiara `github-ci:e2e` PRIMA di `true`
- **WHEN** una card consegna e la CI risponde verde
- **THEN** `true` SHALL girare per primo, la riga `github-ci:e2e` NON SHALL essere eseguita da `sh`, e la consegna SHALL entrare in review con due esiti verdi

#### Scenario: una corsa che aspetta la rete restituisce il posto
- **GIVEN** un tetto di UNA corsa, la card A che ha finito i comandi e aspetta la CI, la card B in coda
- **THEN** B SHALL partire mentre A aspetta
- **AND** A SHALL contare zero fra le corse del dispatcher, e le richieste di A SHALL rispondere «in corso»

#### Scenario: la configurazione è rotta
- **GIVEN** impostazioni di board illeggibili
- **THEN** il cancello SHALL essere spento, e la consegna SHALL procedere come
  su una board che non ne dichiara

#### Scenario: con la merge queue accesa una riga CI non misurata entra in review
- **GIVEN** la merge queue di GitHub accesa su main, e una consegna i cui comandi sono verdi e la cui riga `github-ci:e2e` è chiusa «non misurata» (nessun esito CI entro il tetto)
- **WHEN** il cancello pre-review dà il verdetto
- **THEN** la consegna SHALL entrare in review con lo stato `unknown` e una nota che dice che il verdetto lo dà il gruppo di merge, che rifà la suite su main più la card
- **AND** il cancello NON SHALL riallineare la consegna su main prima dei check, perché lo fa il gruppo di merge
- **AND** un rosso misurato, un comando locale scaduto o mai partito, o un elenco di esiti più corto SHALL rimandarla all'agente come oggi
- **AND** se lo stato della queue non si legge (`unknown`, errore) il cancello SHALL riallineare prima dei check

#### Scenario: un giro di GitHub annullato non è un rosso
- **GIVEN** una consegna coi comandi locali verdi, e una riga `github-ci:*` «non misurata» perché il giro su quel commit è stato annullato o è finito senza verdetto, con la merge queue in qualunque stato
- **WHEN** il cancello pre-review dà il verdetto, anche tre volte di fila
- **THEN** la card SHALL entrare in review con lo stato `unknown` e una nota che dice che la CI non ha dato esito, e il test pesante NON SHALL partire
- **AND** l'agente NON SHALL essere svegliato e NON SHALL contarsi un tentativo; un rosso misurato SHALL tornare all'agente e contare
- **AND** una riga non misurata senza nessun giro dietro (ramo senza commit propri, pull request in conflitto) SHALL rimandarla all'agente, e KANBAN-SAME-RED-01 SHALL valere come prima

### Requirement: KANBAN-16 — Un task pesante aspetta il carico NOSTRO, e non aspetta per sempre

Un task dichiarato PESANTE SHALL partire solo quando la macchina è libera, e la
misura di «libera» SHALL essere il carico prodotto DAI NOSTRI agenti — non il
carico di sistema. Il carico di sistema comprende le applicazioni di chi possiede
la macchina: la notte del 12/08/2026 stava fra 37 e 48 mentre la flotta usava
0,75 core, e frenava noi per colpa di altri.

Quando la sonda propria non risponde, il sistema SHALL ricadere sulla misura di
sistema; quando NESSUNA delle due risponde, il cancello SHALL essere DISATTIVATO.
«Non lo so» non è «no»: un cancello che si chiude senza sonda diventa una
trappola permanente su ogni host che non ne ha una.

Un pesante in attesa SHALL fermare la coda dietro di sé, e questo è voluto: se i
leggeri passassero avanti alzerebbero il carico, e la macchina non risulterebbe
mai scarica.

L'attesa SHALL avere un TETTO, superato il quale il pesante parte comunque. Un
freno senza scadenza è un task perso.

L'attesa per «un altro pesante sta lavorando» SHALL essere contata SEPARATAMENTE
da quella per il carico: sommarle farebbe scadere il tetto del carico prima che
sia mai stato valutato.

La card SHALL dire perché è ferma, e SHALL distinguere «sono io il tappo, con N
dietro» da «un altro pesante sta lavorando».

#### Scenario: carico esterno alto, flotta ferma
- **GIVEN** una macchina carica di lavoro altrui e nessun agente nostro attivo
- **THEN** il pesante SHALL partire

#### Scenario: nessuna sonda
- **GIVEN** un host senza sonde di carico
- **THEN** il cancello SHALL essere disattivato, non chiuso

#### Scenario: l'attesa è troppo lunga
- **GIVEN** un pesante fermo oltre il tetto
- **THEN** SHALL partire comunque, e la card SHALL dirlo

#### Scenario: il pesante aspetta solo la CI remota
- **GIVEN** un pesante in volo i cui controlli pre-review sono `running` con una CI remota registrata (`checks_json.ci`)
- **THEN** SHALL NON contare come pesante al lavoro, e i claim locali SHALL partire
- **AND** finché i controlli pre-review girano sul Mac (nessuna `ci`) il blocco SHALL restare

#### Scenario: il pesante è fermo su una domanda a una persona
- **GIVEN** un pesante in volo il cui turno è fermo su una domanda che aspetta la risposta di una persona
- **THEN** SHALL NON contare come pesante al lavoro, e i claim locali SHALL partire
- **AND** dalla risposta in poi SHALL contare di nuovo; con un altro pesante al lavoro il blocco SHALL restare

### Requirement: KANBAN-17 — Le etichette hanno un vocabolario chiuso, e un agente può solo alzare la mano

Un task SHALL portare etichette da un vocabolario CHIUSO di sette, divise in due
famiglie: chi CHIUDE la card (`visibile`, `decisione`, `invisibile`) e che GENERE
di lavoro è (`bugfix`, `feature`, `chore`, `misura`). Ogni etichetta SHALL
portare la propria SORGENTE — dedotta, umana, o dell'agente.

Le classi di chiusura SHALL essere TRE e non due. Con due, sette piani su
ventinove finivano nella classe che si chiude da sola: misurato l'11/08/2026 su
una coda vera, la ripartizione giusta è 21 visibili, 6 decisioni, 2 invisibili.

Un agente SHALL poter scrivere solo etichette che ALZANO la mano. `invisibile` è
la sola che toglie la revisione umana, e un agente NON SHALL potersela dare né
poter TOGLIERE una classe di chiusura già presente, nemmeno di sponda. Un
tentativo vietato SHALL far cadere l'INTERO gruppo, non solo l'etichetta
proibita: applicarne metà sarebbe obbedire a metà di una richiesta rifiutata.

Le etichette SHALL essere dedotte dai file dei commit PROPRI del task e non da
tutto il ramo, per non ereditare il lavoro di un checkout condiviso.

Una correzione UMANA su una famiglia NON SHALL essere sovrascritta dalla
consegna successiva: basta una sola etichetta non dedotta in quella famiglia
perché la deduzione lasci stare.

Il ricalcolo SHALL cancellare l'INTERA famiglia prima di riscrivere, e quando
non c'è niente da cambiare NON SHALL scrivere.

Filtrare per più etichette SHALL essere una congiunzione, e un'etichetta ignota
NON SHALL filtrare nulla — non SHALL filtrare tutto.

#### Scenario: un agente prova a nascondersi
- **GIVEN** un agente che scrive `invisibile` insieme a `bugfix`
- **THEN** SHALL essere rifiutato
- **AND** NEMMENO `bugfix` SHALL essere scritta

#### Scenario: una correzione umana e una nuova consegna
- **GIVEN** una classe di chiusura corretta a mano
- **WHEN** arriva una nuova consegna
- **THEN** la deduzione NON SHALL sovrascriverla

### Requirement: KANBAN-18 — Archiviare scende, ripristinare scende E risale

Archiviare un task SHALL archiviare tutto il suo sottoalbero: un sottotask
orfano di un padre archiviato sarebbe irraggiungibile.

Ripristinare SHALL andare in DUE direzioni — giù per tutto il sottoalbero, e SU
per tutta la catena degli antenati. Riportare un figlio senza il padre lo
riporterebbe dove nessuno lo vede.

Il ripristino SHALL riportare lo stato ORIGINALE della card: non è una
riapertura, e una card che era in review ci torna.

Archiviare SHALL chiudere anche l'eventuale richiesta di revisione pendente: una
card archiviata non deve lasciarne una in attesa per sempre.

Il ripristino SHALL essere ambito al progetto: un identificativo valido ma di
un altro progetto SHALL non fare NIENTE, e la card SHALL restare in archivio.

> Archiviare aveva una porta sola: l'elenco inchiodava il filtro, la modifica
> rifiutava il campo, e nessuna scrittura riportava indietro. Settantaquattro
> task erano usciti dalla board senza un modo di rivederli.

#### Scenario: un ramo intero
- **GIVEN** un padre con figli e nipoti
- **WHEN** lo si archivia e lo si ripristina
- **THEN** SHALL tornare tutta la checklist annidata

#### Scenario: un figlio ripristinato da solo
- **GIVEN** un figlio archiviato sotto un padre archiviato
- **WHEN** si ripristina il figlio
- **THEN** SHALL tornare anche il padre

#### Scenario: il progetto sbagliato
- **GIVEN** un identificativo valido chiesto da un altro progetto
- **THEN** NON SHALL essere scritto niente

### Requirement: KANBAN-19 — Fermo sui sottotask: si CHIEDE, e non si chiede due volte la stessa cosa

Quando un task resta fermo perché i suoi sottotask non li lavorerà nessuno, il
sistema SHALL portarlo in revisione con una DOMANDA e delle scelte, invece di
lasciarlo in una colonna dove non succede niente.

La domanda NON SHALL essere posta mentre il padre ha un turno VIVO, salvo che sia
il turno stesso a finire: senza questa guardia un passo di checklist spuntato
tagliava il turno in corso.

La domanda NON SHALL ripetersi: due giri producono una domanda sola. E l'opzione
«rimettili in coda» NON SHALL essere offerta una SECONDA volta — quello è
l'anello che si è chiuso su sé stesso tre volte in una notte. Il conteggio SHALL
essere fatto su ciò che è stato SCRITTO, non sull'etichetta di un bottone.

Una domanda SHALL essere riconosciuta come tale solo se l'ha scritta il SISTEMA e
solo all'inizio di una riga: un agente che ripete la frase NON SHALL poterla far
sparire, e citarla dentro un altro messaggio NON SHALL contare.

Una domanda SHALL potersi considerare risolta quando i sottotask si sono
sbloccati, e questa asimmetria è voluta: si può spegnere una domanda superata,
mai accenderne una già risolta.

Il rastrello periodico NON SHALL toccare chi ha un turno addosso o in arrivo, chi
è già in revisione, e chi è appena stato rimesso in coda.

La nota di contabilità SHALL essere scritta PRIMA della domanda: appesa dopo, la
seppellisce.

#### Scenario: un passo spuntato mentre l'agente lavora
- **GIVEN** un padre con un turno vivo e sottotask fermi
- **THEN** SHALL comparire una riga nel filo, e il turno NON SHALL essere tagliato

#### Scenario: la seconda volta
- **GIVEN** una card già rimessa in coda una volta e di nuovo ferma
- **THEN** le scelte offerte NON SHALL comprendere «rimettili in coda»

### Requirement: KANBAN-20 — Non si dispaccia in un repo dove c'è una persona al lavoro

Prima di affidare un task a un agente il sistema SHALL guardare se una sessione
ESTERNA sta lavorando nella stessa cartella. Quando c'è, e la board lavora IN
PLACE, i task SHALL restare in coda con il chip di attesa e NESSUN turno SHALL
partire.

La guardia NON SHALL scattare quando la board usa worktree isolati: lì non ci si
pesta i piedi, ed è la ragione per cui i worktree esistono.

Solo una sessione ATTIVA SHALL contare. Un transcript fermo da un'ora non è
qualcuno che sta scrivendo adesso, e bloccare su quello incastrerebbe la board
per sempre dopo una qualunque finestra lasciata aperta.

L'appartenenza SHALL essere per percorso reale e non per prefisso di stringa: una
cartella che comincia con lo stesso nome NON è dentro.

Una scansione FALLITA SHALL lasciare in piedi il censimento precedente e NON
SHALL mai essere letta come «la cartella è libera». Un errore transitorio del
filesystem non è un permesso.

L'attesa SHALL essere annunciata una volta per episodio e non a ogni giro, e
SHALL sciogliersi da sola quando la sessione esterna tace: nessun gesto umano
SHALL essere necessario.

#### Scenario: una persona nel repo, board in place
- **GIVEN** una sessione esterna attiva nella cartella del progetto
- **THEN** nessun task SHALL essere dispacciato, e i todo SHALL portare il chip di attesa

#### Scenario: la stessa persona, board a worktree
- **GIVEN** la stessa sessione esterna e una board che isola in worktree
- **THEN** il dispatch SHALL procedere

#### Scenario: la scansione non risponde
- **GIVEN** una scansione che fallisce
- **THEN** SHALL valere il censimento precedente, e NON SHALL essere dedotto che non c'è nessuno

### Requirement: KANBAN-21 — Un task nuovo propone un legame solo quando il legame è evidente

Alla creazione di un task il sistema SHALL poter proporre un legame con una card
esistente, e la proposta SHALL essere LESSICALE e deterministica: nessun modello
decide, e la stessa coppia dà sempre la stessa risposta.

La proposta SHALL viaggiare CON la creazione. Proporre dopo aprirebbe una
finestra in cui il legame non voluto esiste già.

SHALL essere considerata solo una card APERTA, e mai la card stessa.

La proposta SHALL richiedere DUE condizioni insieme: un numero minimo di termini
condivisi, e un punteggio sopra una soglia dichiarata. Una parola sola in comune
NON basta, e sotto soglia il default silenzioso SHALL restare «è un task nuovo».

Il genere del legame SHALL discendere dallo STATO del bersaglio: una card già in
lavorazione o in revisione rende il nuovo un SEGUITO, altrimenti un
sottotask.

A parità di punteggio la scelta SHALL essere deterministica — prima il più
recente, poi l'identificativo — così che l'ordine con cui arrivano i candidati
non cambi il risultato.

La proposta SHALL portare il PERCHÉ in parole: il testo del bersaglio, il suo
stato, e i termini che i due hanno in comune.

Il riconoscimento dei DOPPIONI SHALL essere separato dalla proposta e SHALL avere
una guardia sugli identificatori: due testi molto simili che nominano
identificatori DIVERSI NON SHALL essere doppioni, per quanto alto sia il
punteggio. Un testo troppo corto SHALL essere doppione solo se identico.

#### Scenario: una parola in comune
- **GIVEN** un task nuovo che condivide un solo termine con una card aperta
- **THEN** NON SHALL essere proposto nessun legame

#### Scenario: candidati in ordine diverso
- **GIVEN** gli stessi candidati passati in ordine invertito
- **THEN** la proposta SHALL essere la stessa

#### Scenario: identificatori diversi
- **GIVEN** due card molto simili che nominano file o simboli diversi
- **THEN** NON SHALL essere dichiarate doppioni

### Requirement: KANBAN-22 — Il titolo si taglia sulle parole, e un errore non è un titolo

Il titolo di un task SHALL essere ricavato dalla prima riga del testo, e quando
quella riga è più lunga del massimo SHALL essere accorciata senza MAI spezzare
una parola: prima su una fine di frase, poi sull'ultimo spazio utile, e solo per
un testo senza spazi — un indirizzo, per esempio — con un taglio secco.

Il resto del testo SHALL diventare la descrizione, e NON SHALL essere perduto.

Una riscrittura assistita da un modello SHALL essere tentata SOLO quando serve:
NON SHALL toccare un titolo che non è stato troncato ed è già corto — quello
l'ha scelto una persona — né quando la descrizione non aggiunge niente.

La risposta del modello SHALL passare una guardia prima di diventare un titolo, e
la guardia SHALL RIFIUTARE: un testo troppo corto o troppo lungo, una frase
intera con più periodi, e — nominatamente — un messaggio di ERRORE del
fornitore. La riga di comando non solleva un'eccezione quando esce male: risolve
con un testo che comincia per «Error», e senza questo controllo quel testo
diventa il nome della card. È successo.

Un fallimento qualunque SHALL lasciare il titolo com'era: `null` significa «non
toccare», mai «cancella».

#### Scenario: una riga lunghissima senza spazi
- **GIVEN** una prima riga fatta di un solo indirizzo lungo
- **THEN** SHALL essere troncata con un segno di continuazione, e nessuna parola
  SHALL risultare spezzata a metà

#### Scenario: il fornitore esce male
- **GIVEN** una risposta che è un messaggio di errore del fornitore
- **THEN** NON SHALL diventare un titolo

### Requirement: KANBAN-23 — Un'anteprima è evidenza di QUESTA card, o non è un'anteprima

Prima di allegare un'immagine come risultato, il sistema SHALL verificare DUE
cose distinte: che la porta che sta fotografando sia SUA, e che quello che si
vede sia una pagina vera.

L'appartenenza SHALL essere decisa per identità del processo, e in mancanza per
cartella di lavoro CANONICA — con i collegamenti simbolici risolti, perché due
scritture dello stesso percorso non sono due percorsi. Quando non si può sapere,
il sistema SHALL accettare e DIRLO, invece di rifiutare in silenzio.

Un indirizzo locale già registrato SHALL essere riusato solo se risulta ancora
proprio; altrimenti SHALL essere azzerato.

Il CONTENUTO SHALL essere respinto quando la risposta è un errore o quando la
pagina è un segnaposto — un bundle non costruito, una rotta che non esiste, una
connessione rifiutata, un corpo vuoto.

Uno screenshot RIUSCITO ma BIANCO NON SHALL essere evidenza, e questo controllo
SHALL essere separato da quello sul contenuto.

Quando l'anteprima viene respinta, il sistema SHALL RITIRARLA con un motivo
scritto, e NON SHALL semplicemente svuotare il campo: un'assenza senza motivo non
si può verificare.

Il peso della nota SHALL dipendere da CHI ha aperto la porta: se l'ha aperta il
sistema è una riga di servizio, se l'ha messa una persona è una nota da leggere.

La nota SHALL occupare uno SLOT, comprese le sue formulazioni vecchie, così che
non se ne accumulino.

Le porte SHALL essere PRENOTATE fra la scelta e l'avvio, per non essere raccolte
dalla spazzata durante il proprio boot; e la chiusura SHALL abbattere l'ALBERO di
processi e non il solo processo capo — con il solo capo, il pool di porte si
esauriva.

Solo quando una PERSONA chiede di ricatturare, il sistema SHALL scrivere il
motivo anche quando non c'è niente da ritirare: a una consegna normale quel ramo
resta muto.

#### Scenario: la porta è di qualcun altro
- **GIVEN** un indirizzo locale servito da un processo che non è nostro
- **THEN** NON SHALL essere fotografato

#### Scenario: uno screenshot bianco
- **GIVEN** uno screenshot riuscito ma vuoto
- **THEN** l'anteprima SHALL essere ritirata CON un motivo

### Requirement: KANBAN-24 — Il modello si sceglie a maggioranza, e non si scende sotto il pavimento

La scelta del modello per un task SHALL essere presa a più VOTI indipendenti e
risolta per mediana. Un voto solo non basta: misurato il 10/08/2026 su venti
task, due giudizi indipendenti sullo stesso task davano sforzo diverso nel 33,7%
dei casi e piano diverso nel 54,2%; con la mediana di tre voti il disaccordo
sullo sforzo scende al 10,0%.

Su un numero pari di voti SHALL essere scelto il più economico dei due centrali.

Il livello più economico SHALL essere solo un GIUDICE e mai un bersaglio di
esecuzione: SHALL essere tolto dai candidati prima della risoluzione.

Lo sforzo scelto NON SHALL poter scendere sotto quello già impostato sulla board:
la scelta automatica può alzare, mai abbassare.

Il testo dato ai giudici SHALL essere tagliato a CONFINE DI RIGA quando possibile
e SHALL dichiarare di essere un estratto: un taglio a metà frase rendeva due
risposte su tre illeggibili.

Un voto ILLEGGIBILE NON SHALL contare né come astensione né come valore di
mezzo, e il verdetto SHALL essere nullo solo quando nessun voto è leggibile.

Qualunque fallimento — classificatore muto, tempo scaduto, risposta non
interpretabile, livello non disponibile — SHALL ricadere sul modello di ripiego e
NON SHALL mai bloccare il dispatch.

#### Scenario: due voti su tre illeggibili
- **GIVEN** tre voti di cui due non interpretabili
- **THEN** il verdetto SHALL essere quello dell'unico leggibile

#### Scenario: il classificatore non risponde
- **GIVEN** un classificatore che va in errore
- **THEN** SHALL essere usato il modello di ripiego, e il task SHALL partire

### Requirement: KANBAN-25 — Riscrivere il titolo di una card è l'unica volta che un modello tocca ciò che hai scritto

Il sistema SHALL poter proporre un titolo migliore per una card, e questa SHALL
essere l'unica strada per cui un modello riscrive un testo scritto da una
persona. Ogni rifiuto SHALL lasciare il titolo originale ESATTAMENTE dov'era.

Il rifiuto SHALL essere DISTINTO nel motivo: nessun modello collegato, oppure il
titolo va già bene. Un motivo solo non permette di capire se la funzione è rotta
o se ha fatto il suo lavoro.

Sotto una lunghezza minima il modello NON SHALL nemmeno essere interpellato:
riscrivere un titolo già breve costa un turno per non cambiare niente.

Una riscrittura accettata SHALL essere PERSISTITA sulla card, e SHALL restituire
anche il titolo di PRIMA. I due modi di sbagliare qui sono entrambi silenziosi —
una card il cui titolo diventa qualcosa che nessuno ha scritto, e una risposta
che annuncia il titolo nuovo senza averlo salvato — e nessuno dei due produce un
errore a schermo.

#### Scenario: nessun modello collegato
- **GIVEN** una card con un titolo lungo e nessun modello disponibile
- **THEN** SHALL rifiutare dichiarando il motivo, e il titolo SHALL restare quello di prima

#### Scenario: la riscrittura riesce
- **GIVEN** una card riscritta con successo
- **THEN** la card riletta SHALL portare il titolo nuovo, e la risposta SHALL nominare quello vecchio

### Requirement: KANBAN-26 — Un legame si legge dal LEGAME, non cercandolo fra le card disegnate

Un legame di dipendenza fra task SHALL essere risolto dal SERVER, sul database, e
consegnato con la card. NON SHALL essere ricavato cercando l'altro capo fra le
card già scaricate: quell'elenco è tagliato — un progetto, solo le radici, non
archiviati — e un capo fuori dal taglio, tipicamente un SOTTOTASK che per
contratto non è mai una card, non si trova.

Il chip che dichiara l'attesa SHALL comparire anche quando chi blocca non è a
schermo, e SHALL spegnersi quando quello chiude.

Il contatore di chi aspetta SHALL contare anche i dipendenti che non sono card:
altrimenti chi blocca si presenta LIBERO proprio da dove si decide se chiudere il
lavoro.

La stessa regola SHALL valere per i comandi di una notifica: un tasto che deve
risolvere il progetto di un task NON SHALL cercarlo nel feed globale, che è
anch'esso solo radici. Per qualunque sottotask quella ricerca non trova niente, e
il comando ripiega in silenzio su «apri il task» invece di fare ciò che
prometteva.

#### Scenario: chi blocca è un sottotask
- **GIVEN** una card bloccata da un task che non è una card
- **THEN** il chip dell'attesa SHALL comparire lo stesso

#### Scenario: un comando di notifica su un sottotask
- **GIVEN** un tasto di notifica riferito a un sottotask
- **THEN** SHALL eseguire la propria azione, non ripiegare sull'apertura

### Requirement: KANBAN-27 — L'ultimo scambio si legge sulla card, e la contabilità non si spaccia per la consegna

Una card in review SHALL mostrare l'ULTIMO SCAMBIO del suo filo — la domanda in
attesa o la cronaca dichiarata — direttamente a schermo: una domanda che sparisce
senza risposta è lavoro fermo che nessuno vede.

Il riconoscimento di ciò che è uno scambio NON SHALL escludere per tipo alcune
risposte legittime: un predicato troppo stretto fa sparire proprio le risposte
che contano.

La CONTABILITÀ dell'automatismo — quanti tentativi, quanti con modifiche — NON
SHALL essere presentata come la CONSEGNA: è la registrazione di un meccanismo, e
occupare con essa la riga che dovrebbe dire cosa è stato fatto è come una card si
presenta muta.

#### Scenario: una domanda in attesa
- **GIVEN** una card il cui filo si chiude con una domanda
- **THEN** la domanda SHALL essere leggibile sulla card

#### Scenario: una riga di contabilità
- **GIVEN** un messaggio che registra i tentativi dell'automatismo
- **THEN** NON SHALL occupare il posto della consegna

### Requirement: KANBAN-28 — La colonna ha un PAVIMENTO, una crescita e un SOFFITTO

La larghezza di una colonna SHALL essere elastica fra un pavimento e un soffitto,
non fissa: con larghezze fisse l'avanzo su uno schermo largo resta un vuoto morto
a destra.

Il contratto SHALL reggere a OGNI larghezza di finestra. Su una finestra larga le
colonne SHALL crescere e il soffitto SHALL essere davvero applicato; su una
stretta il pavimento SHALL reggere e la riga SHALL tornare a scorrere.

Sul TELEFONO la colonna su cui si decide SHALL valere UNA SCHERMATA INTERA, non
una larghezza pensata per il desktop, e sopra la soglia SHALL tornare alla propria
misura.

Una colonna NON SHALL uscire dalla riga: un elemento flessibile senza minimo
esplicito prende come minimo il proprio contenuto, che può spingere oltre la base
dichiarata. Il rimedio SHALL essere verificabile TOGLIENDOLO — rimetterlo com'era
SHALL far tornare lo sfondamento — e NON SHALL ridurre la colonna sul desktop.

#### Scenario: una finestra molto larga
- **GIVEN** una finestra oltre il soffitto
- **THEN** le colonne SHALL crescere fino al soffitto e non oltre

#### Scenario: il telefono
- **GIVEN** una finestra da telefono
- **THEN** la colonna della decisione SHALL valere una schermata, senza uscire dalla riga

### Requirement: KANBAN-29 — Le colonne d'ARCHIVIO paginano, quelle di LAVORO restano intere

Una colonna che raccoglie ciò che è CHIUSO SHALL disegnare una PAGINA per volta,
non l'intero volume. Misurato sulla macchina viva: su 467 task radice, 449 erano
chiusi, e la colonna li disegnava tutti — un sottoalbero pagato a ogni ridisegno
e dentro ogni trascinamento.

Il conteggio in testa SHALL continuare a dichiarare il TOTALE: paginare non è
nascondere. Il comando che tira su la pagina successiva SHALL dichiarare QUANTI
ne restano, e il numero SHALL calare a ogni pagina.

Le colonne di LAVORO SHALL restare INTERE, senza tetto: sono poche card e ci si
lavora sopra. La card in fondo a una colonna di lavoro SHALL restare
trascinabile.

#### Scenario: trecento task chiusi
- **GIVEN** una colonna d'archivio con molte più card di una pagina
- **THEN** SHALL esserne disegnata una pagina, e il totale SHALL essere dichiarato

#### Scenario: una colonna di lavoro
- **GIVEN** una colonna di lavoro con molte card
- **THEN** SHALL essere disegnata intera, senza comando di paginazione

### Requirement: KANBAN-30 — Il composer non si smonta perché il fuoco è andato altrove

Il campo di scrittura della bacheca NON SHALL essere smontato — perdendo ciò che
è scritto dentro — perché il fuoco è finito su un altro campo del documento. La
condizione SHALL guardare SOLO dentro le colonne: la ricerca, la tavolozza dei
comandi e gli altri campi non gli stanno sopra.

Aprire una card NON SHALL smontarlo su una finestra larga, dove il pannello è un
FRATELLO nel flusso e non lo copre.

Dove il campo va nascosto — un campo dentro una colonna, una finestra stretta —
SHALL essere nascosto per stile e NON SHALL essere DISTRUTTO: alla riapertura il
testo SHALL essere ancora lì.

#### Scenario: la ricerca della bacheca
- **GIVEN** il fuoco su un campo fuori dalle colonne
- **THEN** il testo scritto SHALL sopravvivere

#### Scenario: un campo dentro una colonna
- **GIVEN** un campo che apre dentro una colonna
- **THEN** il composer SHALL essere nascosto ma non distrutto

### Requirement: KANBAN-31 — La dettatura ha DUE gesti, e il microfono sta in OGNI ingresso

La voce SHALL essere un modo per dare un lavoro a un agente: senza, l'unico
ingresso è la tastiera.

SHALL esistere DUE gesti distinti: il TOCCO lascia il microfono acceso finché non
lo si tocca di nuovo; la PRESSIONE TENUTA dura quanto il dito. La trascrizione
SHALL atterrare nel campo, e il testo di una seconda dettatura SHALL essere
AGGIUNTO al precedente, non sostituirlo.

Il microfono SHALL esserci in TUTTI gli ingressi verso un agente — il campo della
bacheca e il filo di un task — non solo nel primo: gli ingressi devono essere
coerenti fra loro, dalla voce ai file.

#### Scenario: il tocco
- **GIVEN** un tocco breve sul microfono
- **THEN** SHALL restare in ascolto fino al tocco successivo

#### Scenario: il filo di un task
- **GIVEN** il campo di scrittura dentro un task
- **THEN** SHALL avere il microfono come quello della bacheca

### Requirement: KANBAN-32 — Copiare un task: il TESTO e il LINK, da due strade

SHALL essere possibile copiare il CONTENUTO di un task — titolo, riga vuota,
descrizione — non solo il suo collegamento: prima esisteva solo il secondo, e
portare un task altrove significava ricopiarlo a mano.

Il gesto SHALL esistere su ALMENO due strade: il menu del pannello e il menu
contestuale sulla card. Dal menu contestuale NON SHALL aprirsi il pannello.

Il risultato SHALL essere CONFERMATO a schermo: una copia silenziosa non si
distingue da una mancata.

Il pannello di condivisione SHALL stare DENTRO la finestra e NON SHALL essere
tagliato dal contenitore che lo ospita: un posizionamento assoluto dentro una
testata che nasconde l'eccedenza lo riduce a una striscia.

#### Scenario: il menu contestuale
- **GIVEN** il tasto destro su una card
- **THEN** SHALL copiare titolo e descrizione senza aprire il pannello

#### Scenario: il pannello di condivisione
- **GIVEN** il pannello aperto
- **THEN** SHALL essere interamente dentro la finestra

### Requirement: KANBAN-33 — Una revisione riga per riga parte in UN commento solo

Ogni riga di una differenza SHALL avere un aggancio per commentarla, e le note
raccolte SHALL partire in UN SOLO commento: su un task in review OGNI commento
risveglia l'agente, e mandarne cinque è chiamarlo cinque volte.

Il commento SHALL portare le ANCORE — percorso e riga — e la riga citata, così
chi legge sa a cosa si riferisce senza aprire niente.

La BOZZA di revisione SHALL sopravvivere a un ricaricamento della pagina, e il
pannello SHALL riaprirsi da sé: una revisione a metà persa è lavoro rifatto.

#### Scenario: tre note su tre righe
- **GIVEN** più note in una sola revisione
- **THEN** SHALL partire un solo commento, con tutte le ancore

#### Scenario: un ricaricamento a metà revisione
- **GIVEN** una bozza non ancora inviata
- **THEN** SHALL sopravvivere, e il pannello SHALL riaprirsi

### Requirement: KANBAN-34 — Done si ordina per CRONOLOGIA, e l'arrivo si vede

La colonna di ciò che è chiuso SHALL essere ordinata per QUANDO è stato chiuso,
l'ultimo in cima: l'ordine manuale a un task chiuso non dice niente, e la card
conservava la posizione della colonna da cui veniva.

L'approvazione SHALL produrre qualcosa di VISIBILE: chiudere il pannello e basta
non dice che è successo. La card SHALL LAMPEGGIARE, e il lampo SHALL prendere il
COLORE della colonna di DESTINAZIONE — è così che si legge dove è andata.

Il lampo SHALL stare DENTRO lo spazio della colonna: un alone più largo del
margine viene tagliato, e il taglio si vede come una riga netta ai lati.

La curva SHALL SALIRE, TENERE e SCENDERE: accesa a piena intensità dal primo
fotogramma non è un lampo, è uno stacco. Al primo istante SHALL essere quasi
spenta, in cima quasi piena, e alla fine spenta.

La card che arriva SHALL essere DENTRO la finestra: se la colonna di
destinazione è fuori schermo, il lampo lo vede solo chi scorre.

#### Scenario: una card approvata
- **GIVEN** un'approvazione
- **THEN** la card SHALL andare in cima a Done e lampeggiare, dentro la finestra

#### Scenario: il primo fotogramma
- **GIVEN** l'inizio del lampo
- **THEN** SHALL essere quasi spento, non a piena intensità

### Requirement: KANBAN-35 — Nel pannello c'è UN SOLO contenitore che scorre, con il composer floating

Nel pannello di un task SHALL esistere UN SOLO contenitore che scorre in verticale.
La conversazione SHALL essere la superficie principale all'apertura. Il titolo,
il composer floating e l'accesso a «Consegna» SHALL restare DENTRO la finestra,
PRIMA e DOPO lo scorrimento, anche con evidenze alte e decine di commenti.

Descrizione e «Finita quando» SHALL aprire la conversazione (KANBAN-MANDATE-01), i sottotask
SHALL aprirsi in «Dettagli»; evidenze, file, verifiche e
comandi della decisione SHALL essere raccolti in «Consegna», accessibile accanto a
«Dettagli» con un gesto a qualunque posizione dello scroll. Le due sezioni SHALL
usare il flusso della conversazione, senza uno scroller concorrente. Chiudere
una sezione NON SHALL muovere il composer. Lo spazio finale dello scroll SHALL
seguire l'altezza misurata del composer, che ha un fondo suo e finisce netto: niente sfumatura.

La sessione dell'agente SHALL stare nella conversazione (KANBAN-73), mai in una
scheda o colonna separata. Il workspace SHALL aprirsi soltanto su richiesta:
in modo stretto come superficie alternativa a piena altezza, in modo LARGO accanto
alla conversazione. Il suo GroupLayout SHALL mantenere un'altezza definita fuori
dallo scroller. Chiudere questa vista NON SHALL chiudere o parcheggiare tab
condivise. L'apertura esplicita di un allegato o una tab SHALL restare possibile.

#### Scenario: il caso peggiore
- **GIVEN** un'evidenza altissima, molti commenti e dettagli aperti
- **THEN** il composer e l'accesso a «Consegna» SHALL restare dentro la finestra
- **WHEN** la persona apre «Consegna»
- **THEN** verifiche e decisioni SHALL essere raggiunte con un solo gesto

#### Scenario: chiudere una sezione
- **GIVEN** una sezione chiusa
- **THEN** il composer NON SHALL spostarsi

### Requirement: KANBAN-36 — CHIUSO non è VUOTO, e uno stato scritto come messaggio non invecchia

Una sezione CHIUSA NON SHALL leggersi come ASSENTE: chiusa una volta, una
descrizione lunga si legge come «non c'è niente di utile». Il sommario di una
sezione chiusa SHALL DICHIARARE quanto c'è dentro e darne un assaggio LEGGIBILE,
senza la punteggiatura del formato.

Uno STATO NON SHALL essere scritto come un MESSAGGIO nel filo: un messaggio non
invecchia. Una nota che dichiara un'assenza SHALL SPARIRE DALLA VISTA quando
l'assenza finisce, e SHALL restare nel registro: si toglie dagli occhi, non dalla
storia.

#### Scenario: una descrizione lunga
- **GIVEN** una descrizione di migliaia di caratteri, appena aperta la card
- **THEN** SHALL leggersene le prime righe e la misura, e un gesto SHALL mostrarla intera

#### Scenario: l'assenza che finisce
- **GIVEN** una nota che dichiarava l'assenza di un'evidenza, e l'evidenza che torna
- **THEN** la nota SHALL sparire dalla vista e restare nel registro

### Requirement: KANBAN-37 — Un feedback nuovo genera una PROPOSTA, e il legame si vede da entrambe le parti

Un feedback scritto sullo stesso tema di un lavoro già in corso SHALL produrre
una PROPOSTA di collegamento, MAI un'attribuzione automatica: finché non è
accettata la bacheca NON SHALL cambiare.

Accettata, il legame SHALL essere visibile su ENTRAMBE le card — quella che
aspetta e quella che è aspettata — e SHALL essere spiegato nel filo.

Il feedback collegato NON SHALL essere assegnato a nessun discorso: è agganciato
a un lavoro, non a una conversazione.

#### Scenario: il tema coincide
- **GIVEN** un feedback nuovo sullo stesso tema di una card aperta
- **THEN** SHALL comparire una proposta, e la bacheca NON SHALL cambiare

#### Scenario: la proposta accettata
- **GIVEN** l'accettazione
- **THEN** il legame SHALL essere visibile su entrambe le card

### Requirement: KANBAN-38 — Le etichette si vedono e filtrano, e una un agente non se la può dare

Le etichette SHALL comparire sulle card, e il filtro SHALL lasciare esattamente
quelle che le portano. È l'alternativa all'aprire una per una decine di
differenze a mano.

Un agente NON SHALL potersi assegnare l'etichetta che lo rende invisibile: il
rifiuto SHALL essere ESPLICITO, con il proprio codice, non un silenzio. Le
etichette LECITE SHALL continuare a passare.

#### Scenario: un agente che si marca invisibile
- **GIVEN** una richiesta di un agente per quell'etichetta
- **THEN** SHALL essere rifiutata con il proprio codice

#### Scenario: il filtro
- **GIVEN** un filtro su un'etichetta
- **THEN** SHALL restare solo le card che la portano

### Requirement: KANBAN-39 — Una consegna che fa conflitto porta la RAGIONE e la firma del SISTEMA

Quando la fusione fallisce, la card SHALL tornare in lavorazione — è giusto — ma
la riga di storico NON SHALL essere identica a quella che scrive una persona
quando ritira una consegna a mano.

La transizione SHALL portare la RAGIONE del ritorno, e SHALL essere FIRMATA dal
SISTEMA: chi legge lo storico deve poter distinguere una decisione umana da un
conflitto tecnico.

La card NON SHALL essere promossa PRIMA di aver fuso: promuovere e poi fondere ha
lasciato card chiuse con i rami mai arrivati a destinazione.

#### Scenario: un conflitto in fusione
- **GIVEN** una fusione che fallisce
- **THEN** la transizione SHALL portare la ragione ed essere firmata dal sistema

#### Scenario: l'ordine fra promozione e fusione
- **GIVEN** una consegna
- **THEN** la card NON SHALL essere promossa prima che la fusione sia riuscita

### Requirement: KANBAN-40 — Un'anteprima si muove SOLO in vista, e il suo tetto è un RAPPORTO

Un'anteprima in movimento su una card SHALL essere in moto SOLO quando è nel
campo visivo, e SHALL fermarsi quando ne esce. Altrimenti ogni card con una clip
tiene un ciclo di decodifica aperto per sempre: N clip in moto per UNA che
qualcuno sta guardando.

Ciò che non è MAI stato guardato NON SHALL essere stato SCARICATO.

Il moto SHALL SEGUIRE lo sguardo: scorrendo, ciò che esce si ferma e ciò che
entra riparte.

Il tetto dell'anteprima sulla card SHALL essere un RAPPORTO rispetto alla card,
NON un'altezza fissa: la colonna ha una larghezza elastica, quindi un numero
fisso di pixel è vero in UNA configurazione e falso in tutte le altre — e falso
proprio nella colonna su cui si decide. Il rapporto SHALL essere lo STESSO a ogni
larghezza, e SHALL essere quello che il protocollo promette agli agenti.

#### Scenario: una clip fuori dal campo visivo
- **GIVEN** una card lontana dalla vista
- **THEN** la sua clip SHALL essere ferma e non scaricata

#### Scenario: due larghezze di colonna
- **GIVEN** la stessa card a due larghezze
- **THEN** il rapporto dell'anteprima SHALL essere lo stesso

### Requirement: KANBAN-41 — Ricatturare l'evidenza non consuma tentativi e non inventa foto

SHALL essere possibile RIFARE l'evidenza di una card in review con un gesto, senza
farla uscire e rientrare: la preparazione avveniva solo al bordo d'ingresso, e una
card che l'evidenza l'aveva PERSA poteva riaverla solo spendendo un turno di
agente per una foto.

La ricattura NON SHALL consumare tentativi di dispacciamento, NON SHALL muovere la
card, e NON SHALL scrivere un commento nel filo — che risveglierebbe l'agente.

Se non c'è NIENTE da avviare, NON SHALL essere prodotta una foto FINTA: SHALL
essere lasciata una NOTA col MOTIVO.

#### Scenario: una ricattura riuscita
- **GIVEN** una card senza evidenza
- **THEN** l'anteprima SHALL comparire, senza consumare tentativi né muovere la card

#### Scenario: niente da avviare
- **GIVEN** nessun modo di produrre l'evidenza
- **THEN** SHALL essere lasciata una nota col motivo, non una foto finta

### Requirement: KANBAN-83 - Un allegato durevole valido precede la fotografia automatica

Un allegato scelto dall'agente o da una persona SHALL essere considerato
evidenza durevole quando il file esiste, è leggibile come immagine o video
ammesso, e non appartiene alla cartella delle fotografie automatiche. Un
diagramma SVG, uno screenshot validato, una clip video o un altro media già
ammesso SHALL restare indipendente dalla pagina viva del worktree.

Quando una consegna ha già un'evidenza durevole valida, la preparazione
automatica SHALL conservarla e NON SHALL avviare un server soltanto per
fotografare la pagina. Un errore o un 503 della pagina automatica NON SHALL
ritirare un allegato indipendente dalla pagina.

Un allegato mancante, illeggibile, non ammesso o già ritirato NON SHALL
costituire un bypass. Una ricattura esplicita da parte di una persona SHALL
potere sostituire l'evidenza; una fotografia automatica stantia o segnaposto
SHALL restare ritirabile con il motivo corretto sulla card.

#### Scenario: diagramma durevole e worktree senza bundle
- **GIVEN** la card ha un diagramma SVG valido e il worktree non ha un bundle
- **THEN** SHALL essere conservato il diagramma, NON SHALL essere avviato un server e un 503 automatico NON SHALL cancellarlo

#### Scenario: allegato non valido
- **GIVEN** la card ha un path mancante o non ammesso
- **THEN** SHALL restare attivo il percorso automatico e nessun bypass SHALL essere concesso

### Requirement: KANBAN-42 — Una card approvata la riapre una PERSONA, e la board lo dice

Una card che esce da CHIUSO SHALL portare un segno che dichiara CHI l'ha riaperta
e QUANDO: in sei ore undici card erano uscite da chiuso, quasi tutte per mano di
agenti, e chi guardava pensava che il lavoro fatto si stesse perdendo.

Un AGENTE NON SHALL poter riaprire una card approvata da una persona: SHALL essere
rifiutato con il proprio codice, e il tentativo NON SHALL lasciare il segno della
riapertura.

Il segno SHALL sparire quando la card torna chiusa.

#### Scenario: un agente che riapre
- **GIVEN** un agente che tenta di riaprire una card approvata
- **THEN** SHALL essere rifiutato, e nessun segno SHALL comparire

#### Scenario: una persona che riapre
- **GIVEN** la riapertura da parte di una persona
- **THEN** il segno SHALL dichiarare chi e quando

### Requirement: KANBAN-43 — «Modifiche» elenca i file DELLA CARD, e sopravvive alla consegna

Il pannello delle modifiche SHALL elencare i file di QUESTA card. Il ramo nasce da
un altro ramo e porta commit che non sono suoi: un confronto con l'antenato comune
li conta, e la card si intesta il lavoro di un'altra sessione.

Il totale in testa SHALL corrispondere all'elenco sotto.

Dopo la CONSEGNA il pannello SHALL RESTARE, leggendo dalla fusione, e SHALL
DICHIARARE da dove legge: sparire proprio quando serve di più è il comportamento
peggiore possibile.

Quando non c'è NIENTE da cui ricostruire, SHALL essere DETTO, non fatto sparire il
pannello.

#### Scenario: un commit ereditato
- **GIVEN** un ramo nato da un altro ramo con lavoro altrui
- **THEN** SHALL essere elencato solo il file della card

#### Scenario: dopo la consegna
- **GIVEN** un ramo già fuso e la copia di lavoro rimossa
- **THEN** il pannello SHALL restare, dichiarando da dove legge

Le RIGHE dell'elenco — sul chip di consegna della card e nell'intestazione di
file del diff — non sono della board: sono il componente condiviso descritto da
`GIT-FILELIST-01`, lo stesso che monta la striscia della chat. Un file
cancellato SHALL portare la sua `D` anche qui, che è la cosa che il chip non
diceva mentre mostrava i suoi `+/-`.

### Requirement: KANBAN-44 — Il riferimento a un task è un GLIFO, con un bersaglio da dito

Il riferimento a un task sulla card SHALL essere un GLIFO COMPATTO, non
l'identificativo per esteso: un chip che non si comprime mai si prende una fetta
della riga e costringe il nome del progetto a troncare.

Il glifo SHALL stare DENTRO la riga e SHALL essere CENTRATO sul testo, e
l'allineamento SHALL REGGERE anche con un altro carattere tipografico: centrare
sulla scatola invece che sul glifo produce uno scarto che cambia con il font.

Col PUNTATORE l'area sensibile SHALL essere quella del glifo; col DITO SHALL
essere allargata almeno alla misura minima raccomandata, restando un glifo
piccolo a schermo.

Il gesto SHALL copiare l'identificativo PIENO e confermarlo, e NON SHALL aprire la
card.

Un titolo lungo SHALL andare a capo AL BORDO, non rientrato sotto il glifo: un
titolo che si incolonna sotto un simbolo diventa una colonna stretta.

#### Scenario: un altro carattere tipografico
- **GIVEN** un font diverso montato
- **THEN** il glifo SHALL restare centrato sul testo

#### Scenario: il dito
- **GIVEN** un dispositivo a tocco
- **THEN** l'area sensibile SHALL raggiungere la misura minima, e il glifo restare piccolo

### Requirement: KANBAN-45 — Il testo scritto NON fa atterrare niente

Premere invio con del TESTO scritto su una card in review SHALL RIMANDARE
all'agente, MAI fondere il ramo.

L'incidente per cui questa regola esiste: qualcuno scrisse un commento e premette
invio; invio eseguiva la PRIMA delle scelte disponibili, e su una card consegnata
la prima scelta è la fusione. Il ramo finì sul principale e il task si chiuse da
solo.

Il comando primario, con del testo scritto, SHALL DICHIARARSI come il rinvio
all'agente e NON SHALL portare l'etichetta della fusione.

Dopo il gesto la card SHALL essere in lavorazione, e il ramo principale SHALL
essere ESATTAMENTE dove era — verificato sul repository, non sull'interfaccia.

#### Scenario: invio con del testo scritto
- **GIVEN** una card consegnata e del testo nel campo
- **THEN** SHALL essere rimandata all'agente, e il ramo principale NON SHALL cambiare

#### Scenario: l'etichetta del comando
- **GIVEN** del testo scritto
- **THEN** il comando primario SHALL dichiarare il rinvio, non la fusione

### Requirement: KANBAN-46 — La board si legge in ENTRAMBI i temi, e il rialzo si vede

Ogni superficie della bacheca — card, superfici rialzate, albero dei file,
barra di stato — SHALL raggiungere il contrasto minimo di leggibilità in
ENTRAMBI i temi.

La bacheca era l'unico pezzo scritto su una tavolozza scura cablata: in chiaro il
testo arrivava a poco più di uno a uno, cioè quasi-bianco su bianco. Non «poco
elegante»: ILLEGGIBILE.

Il RIALZO di una superficie SHALL essere PERCEPIBILE dove deve esserlo, e SHALL
essere verificato anche il caso NEGATIVO — una superficie che nel tema chiaro non
si distingue dallo sfondo SHALL essere riconosciuta come invisibile, o il banco
non sa distinguere i due casi.

Le tinte che portano uno STATO — le lettere dello stato di un file, i segnali
della barra — SHALL essere leggibili in entrambi i temi: una tinta scelta sul
tema scuro può scendere sotto due a uno su quello chiaro.

#### Scenario: il tema chiaro
- **GIVEN** la bacheca in tema chiaro
- **THEN** ogni testo SHALL raggiungere il contrasto minimo

#### Scenario: una superficie che non si distingue
- **GIVEN** un rialzo invisibile nel tema chiaro
- **THEN** il banco SHALL riconoscerlo come tale

### Requirement: KANBAN-47 — Ciò che scorre lo DICHIARA, e una colonna ha UNA barra sola

Una striscia che SCORRE in orizzontale con la barra nascosta SHALL dichiararlo con
un segno visibile, e il segno SHALL SPARIRE quando si è arrivati in fondo. Su ogni
finestra da telefono provata la striscia eccedeva la larghezza e NIENTE lo
segnalava.

Su desktop, dove non scorre, il segno NON SHALL comparire mai.

Una colonna SHALL avere UNA sola barra di scorrimento: due implementazioni
sovrapposte ne disegnano due, e si vedono entrambe al passaggio del puntatore.

#### Scenario: una striscia che scorre su telefono
- **GIVEN** contenuto più largo della finestra
- **THEN** SHALL comparire il segno, e sparire a fine scorrimento

#### Scenario: la colonna
- **GIVEN** una colonna che scorre
- **THEN** SHALL avere una sola barra

### Requirement: KANBAN-48 — Sul telefono nessun testo di card scende sotto il minimo leggibile, e le icone non stipano

A larghezza da TELEFONO nessun testo di una card SHALL scendere sotto il minimo
di leggibilità: il testo secondario toccava il fondo proprio sui dati che
servono a riconoscere una card. Su DESKTOP i valori compatti SHALL restare.

Un'icona piccola NON SHALL stipare più disegno di quanto il suo lato regga: il
difetto segnalato come «sgranata» era una questione di DENSITÀ di tratto, non di
risoluzione. SHALL esistere un rapporto massimo fra lunghezza del tratto e lato, e
la misura SHALL essere LETTA DAL DISEGNO, non da una costante — o il controllo
diventa un non-fare silenzioso.

#### Scenario: una card su telefono
- **GIVEN** una finestra da telefono
- **THEN** nessun testo SHALL scendere sotto il minimo

#### Scenario: un'icona troppo densa
- **GIVEN** un'icona il cui tratto supera il rapporto
- **THEN** il banco SHALL fallire

### Requirement: KANBAN-49 — Il pacchetto della differenza include i file NUOVI, e un rinominato compare UNA volta

Una consegna fatta di soli file NUOVI NON SHALL apparire come una differenza
VUOTA: i file non ancora tracciati SHALL essere INCLUSI nel pacchetto. È il caso
in cui la review non aveva niente da leggere pur essendoci tutto il lavoro.

Le esclusioni dichiarate del repository SHALL essere RISPETTATE: ciò che è
ignorato resta fuori.

I percorsi con SPAZI SHALL sopravvivere: la separazione SHALL usare il
terminatore che non compare mai in un nome.

Un file RINOMINATO SHALL avere lo STESSO percorso nell'elenco e nel corpo della
differenza: da quando l'elenco si costruisce dalle statistiche, un disallineamento
elenca lo stesso file DUE volte. La forma abbreviata del rinominato SHALL essere
risolta al percorso di DESTINAZIONE, senza doppie separazioni, e una freccia che
fa parte del NOME NON SHALL essere scambiata per un rinominato.

#### Scenario: una consegna di soli file nuovi
- **GIVEN** una copia di lavoro con solo file non tracciati
- **THEN** la differenza NON SHALL essere vuota

#### Scenario: un file rinominato
- **GIVEN** un rinominato nella consegna
- **THEN** SHALL comparire una volta sola, col percorso di destinazione

### Requirement: KANBAN-50 — Il fronte di review scatta SOLO alla transizione, e dichiara se è una domanda

L'avviso dedicato all'arrivo in review SHALL essere emesso SOLO alla TRANSIZIONE
verso quello stato: emetterlo a ogni aggiornamento produrrebbe una tempesta di
banner. Uno stato già in review NON SHALL riemetterlo, e uno stato diverso NON
SHALL emetterlo affatto. Un task visto per la PRIMA volta già in review SHALL
notificare.

Il fronte SHALL DICHIARARE se la consegna è una DOMANDA, e il campo SHALL esserci
SEMPRE — esplicitamente vuoto quando non lo è. Con il campo OMESSO, un client
nuovo su un server vecchio offrirebbe «approva» su un task che sta aspettando una
risposta.

La domanda SHALL essere l'ULTIMA parola dell'agente, non una già superata, e le
righe di TRANSIZIONE NON SHALL contare come parola di nessuno: il servizio ne
scrive una a ogni cambio di stato, e senza il filtro quella — che arriva sempre
per ultima — seppellirebbe ogni domanda. Una domanda SENZA opzioni resta una
domanda.

Il filo NON SHALL essere letto quando il fronte non scatta, e una lettura che
FALLISCE NON SHALL mangiarsi il banner.

#### Scenario: un aggiornamento su un task già in review
- **GIVEN** un task che era già in review
- **THEN** il fronte NON SHALL essere riemesso

#### Scenario: una consegna che non è una domanda
- **GIVEN** una consegna normale
- **THEN** il campo della domanda SHALL essere presente ed esplicitamente vuoto

### Requirement: KANBAN-71 — Una card ferma su una domanda lo DICE, e continua a dirlo dopo un riavvio

Una card la cui ULTIMA parola nel filo e' una domanda senza risposta SHALL
dichiararsi in attesa di una persona, e la dichiarazione SHALL essere DERIVATA
dal filo a ogni lettura.

Non SHALL bastare l'annuncio vivo. L'attesa viaggia come evento a fronte, che si
emette una volta e non e' conservato da nessuno: dopo un riavvio del server, una
ricarica della pagina, o per un client collegatosi DOPO il fronte, la card
tornerebbe a mostrare il chip che aveva — «in coda» sopra un turno fermo su una
domanda che nessuno puo' vedere. Misurato il 2026-09-01 sulla board vera: una
card e' rimasta 36 ore cosi', e la coda si leggeva come un dispatcher rotto.

La dichiarazione NON SHALL essere scritta in `dispatch_state`. Quel chip fa
USCIRE il task da `ACTIVE_DISPATCH_STATES`, che e' la porta del recupero orfani:
un task fermo su un pannello resterebbe `in_progress` per sempre dopo un
riavvio. NON SHALL essere nemmeno una colonna propria: l'attesa finisce quando
qualcuno risponde, e un valore persistito resterebbe acceso su un turno gia'
ripartito.

Le righe di SERVIZIO e di TRANSIZIONE NON SHALL coprire la domanda: ne arriva
una a ogni giro e sono proprio cio' che seppelliva l'ultima parola vera. Una
consegna che offre soltanto azioni di board NON SHALL contare come domanda.

Una domanda APPARTIENE al suo turno. Se un turno NUOVO e' cominciato dopo che la
domanda e' stata posta, quella domanda NON SHALL piu' trattenere: il turno che
l'aveva posta e' morto, e un agente sta gia' lavorando sopra. Senza questa
guardia la card reclamava la tua attenzione sopra una domanda vecchia di 36 ore
mentre un agente nuovo lavorava — segnalato appena messo in produzione.

#### Scenario: una domanda di un turno morto
- **GIVEN** una domanda posta PRIMA dell'inizio del turno in corso
- **THEN** il task NON SHALL dichiararsi in attesa di una persona

#### Scenario: un turno fermo su una domanda, in Todo o in corso
- **GIVEN** un task in `todo` o `in_progress` la cui ultima parola e' una domanda
- **THEN** il task SHALL dichiararsi in attesa di una persona

#### Scenario: la risposta spegne l'attesa
- **GIVEN** un task in attesa a cui una persona ha risposto
- **THEN** il task NON SHALL piu' dichiararsi in attesa

#### Scenario: una nota di servizio dopo la domanda
- **GIVEN** una domanda seguita da una nota di servizio della macchina
- **THEN** il task SHALL restare in attesa

### Requirement: KANBAN-51 — Un vincolo del database diventa un messaggio, e il messaggio non porta SQL

Una violazione di un vincolo del database SHALL essere tradotta in un rifiuto
LEGGIBILE, e la traduzione SHALL essere provata sugli errori VERI prodotti dal
database, non su stringhe inventate.

Il messaggio SHALL nominare il CAMPO e dire cosa è ammesso — l'intervallo, o
l'elenco dei valori — e NON SHALL contenere SQL: chi lo legge è una persona
davanti a un modulo.

Un vincolo che la traduzione NON CONOSCE SHALL comunque produrre un rifiuto senza
SQL. Un errore che NON è una violazione di vincolo NON SHALL essere tradotto:
resta un guasto del server, e travestirlo da errore dell'utente manda a
correggere la cosa sbagliata.

#### Scenario: un valore fuori dall'intervallo
- **GIVEN** un campo numerico fuori dai limiti
- **THEN** il rifiuto SHALL nominare il campo e l'intervallo, senza SQL

#### Scenario: un errore che non è un vincolo
- **GIVEN** un guasto diverso
- **THEN** NON SHALL essere tradotto in un rifiuto dell'utente

### Requirement: KANBAN-52 — Il pannello non LEGGE quando nessuno lo guarda, e la sessione si taglia in UNA passata

Il pannello di un task interroga la cronologia a intervalli. NON SHALL farlo
quando non ha un posto nel layout, e SHALL SALTARE il giro quando la finestra non
è in vista — senza smontare il proprio orologio. Congelare i DISEGNI di una
superficie nascosta non ferma gli effetti di un sottoalbero già montato: un
pannello parcheggiato dietro un'altra superficie continuava a leggere.

Al ritorno in vista SHALL RECUPERARE, e SHALL farlo sullo STESSO ascoltatore, non
su uno nuovo per giro.

Il taglio della sessione fra i commenti SHALL essere UNA passata, non un filtro
PER RIGA: quello percorreva l'intera cronologia una volta per ogni commento —
centinaia di letture per giro, ogni pochi secondi. Il costo SHALL essere
LIMITATO, e il banco SHALL misurarlo.

Un intervallo il cui contenuto NON è cambiato SHALL restituire lo STESSO oggetto:
la lettura ricostruisce i messaggi da zero a ogni giro, quindi solo un confronto
di VALORE può tenere stabile ciò che non è cambiato — e un messaggio CRESCIUTO a
metà stream ha lo stesso istante e un corpo più lungo, quindi riusare il vecchio
lì congelerebbe l'anteprima viva.

I confini fra i tratti di sessione NON SHALL aprire né chiudere l'elenco, e una
serie di confini consecutivi SHALL COLLASSARE in uno: con decine di commenti e
due turni di agente non si disegnano decine di separatori. I turni umani iniettati
nella sessione SHALL essere tolti: il filo li mostra già.

#### Scenario: la finestra in secondo piano
- **GIVEN** il pannello aperto e la finestra non in vista
- **THEN** il giro di lettura SHALL essere saltato

#### Scenario: un messaggio cresciuto a metà stream
- **GIVEN** lo stesso istante e un corpo più lungo
- **THEN** l'intervallo SHALL essere ricostruito, non riusato

### Requirement: KANBAN-53 — La stessa forma su due lati non può divergere in silenzio

Le forme che esistono in DUE copie su lati che non possono condividere il
dizionario — il riassunto di un tentativo scritto nel filo e la riga mostrata a
schermo — SHALL produrre lo STESSO testo, e il banco SHALL confrontarle
direttamente. Una copia che diverge è come il commento nel filo e lo schermo
iniziano a raccontare due cose diverse dello stesso tentativo.

Nella seconda lingua il PLURALE SHALL essere corretto, e gli stati SENZA numeri
SHALL comunque avere una parola.

Il riassunto di una descrizione SHALL prendere la prima riga di PROSA, senza i
marcatori del formato; le righe di sola DECORAZIONE NON SHALL essere un accenno.
Il taglio SHALL essere alla lunghezza dichiarata, senza spazio penzolante prima
dei puntini. Senza descrizione NON SHALL essere inventato un accenno.

I separatori delle migliaia SHALL esserci anche a quattro cifre — la
localizzazione predefinita li salterebbe — e gli ordini di grandezza SHALL
restare coerenti fra loro.

Copiare un task SHALL produrre titolo e descrizione separati da una riga vuota,
senza righe vuote in coda e senza gli spazi ai bordi.

#### Scenario: le due copie della stessa forma
- **GIVEN** lo stesso tentativo reso dai due lati
- **THEN** il testo SHALL essere identico

#### Scenario: un numero a quattro cifre
- **GIVEN** un conteggio di migliaia
- **THEN** SHALL portare il separatore

### Requirement: KANBAN-54 — Gli allegati di un task sono UNA lista, e l'anteprima ne fa parte

Gli allegati di un task — l'anteprima e quelli del filo — SHALL formare UNA lista
UNIVOCA e ORDINATA, con l'anteprima per PRIMA. Arrivando da un campo suo e non da
un commento, l'anteprima restava FUORI dalla lista e quindi fuori dalle schede.

Un allegato che è ANCHE l'anteprima SHALL avere UNA sola voce.

Ogni percorso SHALL produrre un identificativo di superficie STABILE.

Il TIPO SHALL essere deciso dal SUFFISSO: una clip di consegna è un VIDEO, non
un'immagine — disegnarla come immagine produce un'icona rotta e un visore che non
la conosce. La verifica SHALL tollerare i parametri e i frammenti di un indirizzo
già costruito, e una sottostringa a metà percorso NON SHALL contare.

Senza percorso NON SHALL esserci nessun tipo.

#### Scenario: una clip di consegna
- **GIVEN** un allegato con il suffisso di un video
- **THEN** SHALL essere trattato come video

#### Scenario: l'anteprima allegata anche al filo
- **GIVEN** lo stesso file in entrambi i posti
- **THEN** SHALL comparire una volta sola

### Requirement: KANBAN-55 — Leggere un task non apre o chiude superfici condivise

L'apertura normale di un task SHALL mostrare la conversazione senza aprire,
promuovere, parcheggiare o chiudere tab del workspace. Una precedente preferenza
locale di apertura automatica NON SHALL cambiare questa regola.

Le superfici aperte esplicitamente con «Apri nel workspace» SHALL mantenere
identità, URL e contesto condiviso. Chiudere la preview, tornare alla conversazione
o riaprire il task NON SHALL chiudere o rinavigare queste superfici.

#### Scenario: leggere e chiudere un task con tab già presenti
- **GIVEN** un task con un manifesto di due tab e una finestra progetto aperta
- **WHEN** il task viene aperto e chiuso senza chiedere le tab
- **THEN** nessuna superficie viene aperta, chiusa o modificata automaticamente

#### Scenario: mantenere le superfici richieste
- **GIVEN** due tab promosse esplicitamente nel workspace
- **WHEN** il task viene chiuso, riaperto e richiuso
- **THEN** le due tab e il manifesto condiviso restano invariati

### Requirement: KANBAN-56 — L'indice discorso→task si SOSTITUISCE, e sveglia solo chi è cambiato

L'indice che lega un discorso al suo task SHALL essere SOSTITUITO a ogni lettura,
non FUSO: un task che perde il legame — o che viene archiviato — sparisce dal
feed, e fondendo resterebbe a puntare per sempre a una scheda che non c'è.

Un aggiornamento IDENTICO NON SHALL svegliare nessuno e NON SHALL cambiare
identità: il feed si rilegge a ogni evento, a raffica durante un dispatch, e ogni
rilettura produce oggetti nuovi quasi sempre uguali.

Un cambiamento VERO SHALL svegliare SOLO il discorso cambiato, e anche la
SPARIZIONE SHALL svegliare: la riga che ne dipendeva deve poter smettere.

#### Scenario: un task che esce dal feed
- **GIVEN** un legame che sparisce
- **THEN** l'indice SHALL perderlo, e chi lo guardava SHALL essere svegliato

#### Scenario: una rilettura identica
- **GIVEN** lo stesso contenuto riletto
- **THEN** nessuno SHALL essere svegliato

### Requirement: KANBAN-57 — Ogni chip della riga di dettaglio è coperto dalla condizione che disegna la riga

OGNI elemento disegnato dentro la riga condizionale di una card SHALL essere
compreso nella condizione che decide se quella riga esiste. Un elemento fuori
dalla condizione non compare MAI, e il difetto è invisibile a ogni misura: il
database, il feed e la condizione compilata dicevano tutti la cosa giusta mentre
a schermo non c'era niente — tre giri di diagnosi.

Il banco SHALL rilevare da sé gli elementi NON mappati, o si limita a confermare
la mappa che qualcuno ha scritto e resta verde mentre la prova a schermo diventa
rossa.

Il predicato di un elemento SHALL essere UNO SOLO, dichiarato una volta: due copie
divergono, e nel caso vero una delle due faceva comparire il chip su un valore
ZERO.

#### Scenario: un chip nuovo non aggiunto alla condizione
- **GIVEN** un elemento dentro la riga ma fuori dal predicato
- **THEN** il banco SHALL fallire

#### Scenario: un valore zero
- **GIVEN** un conteggio pari a zero
- **THEN** il chip NON SHALL comparire

### Requirement: KANBAN-58 — Fondere due card non perde NIENTE, e non crea anelli

La fusione di due card SHALL portare sulla superstite il FILO della card
assorbita, con l'AUTORE di ogni commento invariato, i SOTTOTASK — e i loro
discendenti — VIVI: la cascata dell'archiviazione NON SHALL portarseli via.

La card assorbita SHALL essere ARCHIVIATA, non cancellata, ed ENTRAMBE SHALL DIRE
dove è finito il lavoro.

I puntatori di BLOCCO SHALL passare alla superstite, e il blocco SHALL TENERE:
archiviare il bloccante lo farebbe contare come finito, e il dipendente
partirebbe mentre il lavoro è ancora da fare. La superstite NON SHALL diventare
bloccante di sé stessa, e chi la bloccava NON SHALL ripuntare su di lei: sarebbe
un anello.

La ricevuta SHALL dire QUANTO è stato spostato, e senza dipendenti NON SHALL
inventare niente.

NON SHALL essere fusa una card con sé stessa, una di un'altra bacheca, una con un
agente VIVO — il suo spazio di lavoro resterebbe orfano — una GIÀ archiviata, né
una superstite che è SOTTOTASK di quella che sparisce.

I possibili doppioni SHALL essere cercati sulla PROPRIA bacheca, e una card
ARCHIVIATA NON SHALL contare come doppione.

#### Scenario: i sottotask della card assorbita
- **GIVEN** una fusione
- **THEN** SHALL restare vivi sotto la superstite

#### Scenario: chi bloccava la superstite
- **GIVEN** un puntatore di blocco che verrebbe spostato
- **THEN** NON SHALL ripuntare sulla superstite

### Requirement: KANBAN-59 — Il documento del protocollo e l'envelope dicono le STESSE regole

Il documento che descrive il protocollo della bacheca e il messaggio di apertura
che un agente riceve SHALL portare le STESSE regole, e il banco SHALL verificarlo
regola per regola: ne portava la metà, e due — l'ultimo miglio, e non toccare
l'ambiente di una persona senza il suo consenso — non c'erano proprio.

Il documento NON SHALL promettere PIÙ di quanto l'envelope porti: un documento che
dice il falso SU SÉ STESSO costa più di un documento assente, perché lo si crede.

#### Scenario: una regola tolta dall'envelope
- **GIVEN** il documento che la dichiara ancora
- **THEN** il banco SHALL fallire

#### Scenario: una regola aggiunta al documento
- **GIVEN** nessuna regola corrispondente nell'envelope
- **THEN** il banco SHALL fallire

#### Scenario: l'envelope torna a crescere
- **GIVEN** un kickoff di una card tipica oltre 16.500 byte, o un fan-out oltre 7.000
- **THEN** il banco SHALL fallire: una regola vive in un posto solo (un cancello, la descrizione di un tool, il documento) e l'envelope porta al più una riga di rinvio

### Requirement: KANBAN-60 — Un collegamento consegnato si SONDA, e il dubbio non lo mostra

Un indirizzo consegnato SHALL essere SONDATO prima di essere mostrato come vivo.
Una risposta positiva SHALL valere VIVO; un errore del servizio, un rifiuto e
un'assenza di risposta SHALL valere MORTO — e un collegamento morto NON SHALL
essere mostrato.

L'esito SHALL essere tenuto in cache per una finestra: indirizzi identici nella
stessa finestra NON SHALL essere sondati più volte, e indirizzi diversi SHALL
essere sondati separatamente.

Un indirizzo MAI sondato NON SHALL avere una voce in cache: sarà la prossima sonda
a valutarlo.

#### Scenario: un servizio che non risponde
- **GIVEN** nessuna risposta entro il tempo
- **THEN** il collegamento NON SHALL essere mostrato

#### Scenario: lo stesso indirizzo due volte
- **GIVEN** due richieste ravvicinate
- **THEN** SHALL essere sondato una volta sola

### Requirement: KANBAN-61 — La scheda di consegna dice COSA è stato fatto, e non occupa la card per dire che non lo sa

La scheda di consegna SHALL riportare i numeri della consegna quando ci sono, e
quando NON ci sono NON SHALL mostrare uno zero muto né un rimando: una frase che
dice che l'informazione è altrove occupava la maggior parte della figura.

Senza codice consegnato SHALL essere scritto COSA è stato fatto quando il filo ha
una parola, e quando non ce l'ha SHALL essere DETTO, col MOTIVO.

Il testo SHALL andare a capo sulle PAROLE, SHALL dichiarare il troncamento, e una
parola più lunga della riga SHALL essere TAGLIATA invece di sforare. Un riassunto
lungo SHALL spezzarsi in righe entro un tetto.

Il rapporto fra altezza e larghezza SHALL restare sotto la soglia della card.

Il testo SHALL essere reso sicuro per il formato: caratteri speciali, a-capo e
spazi multipli NON SHALL rompere il file né il disegno.

Le etichette mostrate SHALL avere un tetto, e i passi chiusi SHALL comparire solo
se esistono dei sottotask.

La scheda SHALL riconoscere SÉ STESSA, e non confondersi con un'evidenza
qualunque.

Un ramo senza commit NON SHALL essere detto «non consegnato» quando il turno in
corso ha una consegna scritta, il ramo ha zero file e il worktree zero file non
committati: la scheda SHALL dire che non c'è niente da unire. Con file non
committati, con un conteggio ignoto o senza consegna di questo turno SHALL
restare detto che il lavoro non è consegnato.

Un ramo con un commit di consegna registrato NON SHALL essere detto «senza
commit», anche quando il conto dei file non è stato misurato. La card entra in
review prima che git venga letto: chi registra commit e conto SHALL ridisegnare la
scheda.

#### Scenario: commit registrato dopo l'ingresso in review
- **GIVEN** una card entrata in review e un ramo con un commit, su un repo il cui `origin/main` non ha antenati in comune
- **WHEN** la consegna viene registrata
- **THEN** la scheda NON SHALL dire che il ramo non ha commit

#### Scenario: un lavoro finito che non aveva codice da scrivere
- **GIVEN** una consegna scritta in questo turno, zero file sul ramo e zero non committati
- **THEN** la scheda SHALL dire che non c'è niente da unire

#### Scenario: nessun codice consegnato
- **GIVEN** una consegna senza modifiche
- **THEN** NON SHALL comparire uno zero né un rimando, ma cosa è stato fatto

#### Scenario: un titolo con caratteri speciali
- **GIVEN** un testo che contiene caratteri del formato
- **THEN** il file SHALL restare valido

### Requirement: KANBAN-62 — Lampeggia l'ATTRAVERSAMENTO, non lo stato

Una card SHALL lampeggiare quando ATTRAVERSA un confine di colonna, e NON SHALL
lampeggiare per il fatto di TROVARSI in quella colonna: è la transizione a essere
l'informazione.

Il PRIMO caricamento NON SHALL far lampeggiare niente — una lista appena arrivata
non è una lista che si è mossa — e una card mai vista prima NON SHALL lampeggiare.

Una card ferma nella propria colonna NON SHALL rilampeggiare a ogni rilettura.

OGNI confine SHALL contare, non solo l'ultimo: e una card riaperta che poi torna
SHALL lampeggiare a ogni attraversamento.

Più card mosse insieme — da una diramazione o da un altro dispositivo — SHALL
lampeggiare TUTTE.

Il lampeggio SHALL dichiarare la colonna di arrivo.

#### Scenario: il primo caricamento
- **GIVEN** la lista appena arrivata
- **THEN** niente SHALL lampeggiare

#### Scenario: una card ferma
- **GIVEN** riletture successive senza movimenti
- **THEN** la card NON SHALL rilampeggiare

### Requirement: TASKLINK-01 — Il permalink di un task è un PERCORSO, e la forma vecchia continua a funzionare

Il collegamento a un task SHALL essere un PERCORSO pulito, senza query e senza
caratteri codificati, e SHALL fare il giro completo costruzione → lettura. Una
barra finale SHALL essere tollerata; un percorso malformato SHALL essere
rifiutato.

Davanti all'identificativo il percorso SHALL poter portare il TITOLO del task in
forma leggibile, e quel prefisso SHALL essere DECORATIVO: la lettura SHALL
ignorarlo del tutto e risolvere sul solo identificativo finale. Un prefisso
sbagliato, o rimasto indietro rispetto a un titolo cambiato, SHALL aprire lo
stesso task di un percorso senza prefisso. Una URL già ferma su quel task NON
SHALL essere riscritta per aggiornarne la decorazione.

La forma storica con la query SHALL continuare a essere LETTA, e SHALL essere
spezzata sul PRIMO separatore. Un collegamento che porta entrambe le forme SHALL
far vincere il percorso.

Il bersaglio SHALL essere riconosciuto solo sulla PROPRIA origine: un'origine
estranea, o un indirizzo che non è un task, SHALL valere NIENTE — e chi chiama
ripiega sull'apertura fuori dall'app.

L'apertura SHALL riflettersi nella URL con una SOSTITUZIONE quando la forma
storica va aggiornata, e con un'aggiunta altrimenti; già riflessa NON SHALL essere
ripetuta a vuoto, e in una finestra-gruppo NON SHALL ripetersi. La chiusura SHALL
tornare alla radice, e già alla radice SHALL essere un non-fare. La riflessione NON
SHALL cancellare ciò che non le appartiene.

Il ritorno indietro e avanti del browser SHALL riportare il bersaglio a chi
ascolta, e la disiscrizione SHALL staccare davvero.

Un collegamento aperto dal service worker SHALL aprire il cassetto del task; SHALL
accettare anche la forma assoluta e quella storica; SHALL restare MUTO su tutto ciò
che non è un collegamento profondo; e senza service worker SHALL essere un
non-fare, non un errore. Un collegamento a un topic SHALL aprire la tab del topic.

#### Scenario: un collegamento nella forma storica
- **GIVEN** un indirizzo con la query di una volta
- **THEN** SHALL essere letto, e l'apertura SHALL aggiornarlo al percorso pulito

#### Scenario: il titolo davanti all'identificativo non è più quello
- **GIVEN** un collegamento con un prefisso leggibile sbagliato
- **THEN** SHALL aprire lo stesso task di un collegamento senza prefisso

#### Scenario: un'origine estranea
- **GIVEN** un collegamento a un'altra origine
- **THEN** NON SHALL essere riconosciuto come bersaglio interno

### Requirement: STRIPMD-01 — L'anteprima di un piano è TESTO, e non perde le parole

La riduzione a testo semplice SHALL togliere i marcatori — titoli, grassetto,
corsivo, barrato, elenchi, citazioni — e CONSERVARE le parole. I collegamenti e le
immagini SHALL essere ridotti al loro testo o alla loro descrizione, mai
cancellati.

I recinti di codice SHALL sparire CONSERVANDO il contenuto del codice in linea:
un'anteprima che perde il nome di un comando non è più un'anteprima di quel piano.

Su un testo già semplice, e sul testo vuoto, SHALL essere un non-fare.

#### Scenario: un collegamento
- **GIVEN** un collegamento in formato markdown
- **THEN** SHALL restare il suo testo

#### Scenario: testo già semplice
- **GIVEN** un testo senza marcatori
- **THEN** SHALL uscire identico

### Requirement: KANBAN-63 — L'identità di una bacheca e le righe di transizione non si derivano a occhio

L'identificativo di una bacheca SHALL nascere dal percorso con una forma
DETERMINISTICA e DICHIARATA — nome della cartella più un suffisso derivato — e
SHALL essere inchiodato a un vettore noto: qualunque copia che lo riderivi da sé
nega quel vettore. Una barra finale SHALL cambiare il risultato, perché cambia il
percorso.

L'evento di cambio di stato SHALL dire da dove a dove, e con una ragione SHALL
aggiungerla senza spostare il confine: senza ragione il contenuto SHALL restare
IDENTICO a prima, o le righe già scritte diventano illeggibili. Una ragione che
contiene la stessa freccia o un altro separatore NON SHALL spostare il confine. La
ragione SHALL essere UNA riga con un TETTO: è una riga di cronologia, non un
thread.

Ciò che non è una transizione NON SHALL essere letto come tale.

#### Scenario: una ragione che contiene una freccia
- **GIVEN** un testo di ragione con dentro il separatore
- **THEN** il confine della transizione NON SHALL spostarsi

#### Scenario: una transizione senza ragione
- **GIVEN** nessuna ragione
- **THEN** il contenuto SHALL essere identico alla forma precedente

### Requirement: KANBAN-64 — Perché una card è ferma: una frase per ogni motivo, e il buco si DICHIARA

OGNI motivo per cui una card non si muove SHALL avere una frase, e la frase SHALL
dire COSA SUCCEDE DOPO. Quando la ragione NON si sa SHALL essere DICHIARATO il
buco: NON SHALL essere scritto «in coda», che è un'affermazione sull'ordine.

NESSUNA frase SHALL usare la parola che sulla card significa il CONTRARIO.

In revisione con la checklist APERTA la card è FERMA e SHALL dirlo; con la
checklist chiusa non c'è niente da dire. «Rinviata» in revisione SHALL essere
riconosciuta come falsa: da quella colonna non dispaccia nessuno. La checklist
aperta SHALL battere una promessa di rinvio, perché è la mossa più utile delle
due. Con una domanda aperta la ragione SHALL TACERE: la mossa è la persona. Una
consegna pulita con la checklist aperta NON è pulita: SHALL vincere «ferma».

In backlog «rinviata» SHALL diventare «ferma» — da lì non riparte niente — e una
finestra di rinvio scaduta SHALL restare una bugia. Senza NESSUNA promessa SHALL
tacere: il parcheggio si vede dalla colonna.

In corso SENZA agente SHALL essere detto, invece di sembrare in movimento; con un
agente dentro, o una persona sopra, non c'è niente da dire.

L'attesa di uno slot SHALL dire QUANTI ce ne sono davanti, col tono di una coda
che scorre. Un lavoro pesante TRATTENUTO SHALL dire che è LUI il tappo, non «in
coda, zero davanti». Un pesante IN VOLO SHALL avere una frase propria — non quella
del carico — e SHALL fermare OGNI card, non solo le pesanti. Né il pesante in volo
né il tappo SHALL coprire le ragioni proprie della card. «Aspetta uno slot» e «non
partirà mai» NON SHALL essere la stessa parola.

Il rinvio e il bloccante SHALL venire PRIMA del budget dei tentativi. Un bloccante
chiuso o archiviato NON SHALL bloccare più, con lo STESSO predicato del cancello
di dispatch. Interruttore spento e bacheca senza cartella SHALL essere due «non
partirà» detti in modo DIVERSO.

Uno step NON SHALL MAI essere «in coda»: la sua ragione è sempre il padre.

Il debito di consegna SHALL essere dichiarato solo quando è VERO — consegna
registrata e verdetto misurato — e senza l'identificativo della consegna NON è
stato verificato niente: SHALL tacere. «Non lo so» NON SHALL essere presentato
come un fatto. E vale solo su una card CHIUSA: in revisione non essere sul ramo
principale è la norma.

I plurali SHALL essere corretti: nessuna frase SHALL dire «uno … aperti».

A wait for the machine SHALL keep the words it was first said with for five
minutes while its motive stands: the figures in the sentence are of the moment,
and the wait "by resources" moves between its motives seconds apart. The heat is a
motive of its own and SHALL be said as it starts and dropped as it ends. A gap
shorter than 90 s SHALL NOT take the reason off the card. Two reads of the board
page with the same waits SHALL be the same bytes, so the second answers "not
modified".

#### Scenario: un pesante in volo
- **GIVEN** un lavoro pesante in corso
- **THEN** ogni card SHALL dirlo con la frase propria, senza coprire le proprie ragioni

#### Scenario: una ragione ignota
- **GIVEN** nessun motivo determinabile
- **THEN** SHALL essere dichiarato il buco, non «in coda»

### Requirement: KANBAN-65 — Chi lavora uno step senza agente suo, e cosa chiede una domanda

La forma AMBIGUA SHALL essere UNA sola: in corso, figlio, senza topic e senza
chip. È quella che finora non diceva niente.

Un antenato SHALL contare come «al lavoro» solo se è VIVO, in corso e con un
agente dentro. Il padre che lo lavora nel proprio turno SHALL essere detto sulla
card, con CHI. Se NESSUN antenato è al lavoro SHALL essere detto, così il triage
lo vede. SHALL vincere il PRIMO antenato al lavoro, non il padre diretto.

Una nota di servizio dopo una domanda NON SHALL mangiarsela; una parola vera dopo
la domanda SHALL chiuderla.

Una domanda le cui opzioni sono TUTTE azioni che la bacheca sa eseguire NON è una
domanda: è una CONSEGNA. Un'etichetta decorata SHALL sopravvivere al filtro e
restare un'azione. Un insieme MISTO SHALL restare una domanda: un'opzione che la
bacheca non può eseguire ha bisogno di una persona. Nessuna opzione SHALL restare
una domanda; nessun blocco NON è una domanda.

L'insieme delle azioni riconosciute SHALL coincidere con quelle che il server
esegue davvero, e con nient'altro.

#### Scenario: opzioni tutte eseguibili dalla bacheca
- **GIVEN** una domanda le cui opzioni sono tutte azioni di bacheca
- **THEN** SHALL essere trattata come consegna, non come domanda

#### Scenario: uno step figlio senza agente
- **GIVEN** uno step in corso, senza topic e senza chip
- **THEN** SHALL essere detto chi lo lavora, o che non lo lavora nessuno

### Requirement: CAUTHOR-01 — Un titolo tagliato a metà parola NON è un nome

Sulla bacheca viva, il 13/08/2026, quattrocentoquattro autori distinti erano NOMI
DI TOPIC — e il nome del topic di un agente dispacciato è il titolo del task
tagliato a sessanta caratteri. Una frase mozzata al posto di un nome è ciò che
questa etichetta esiste per correggere.

I ruoli riservati SHALL restare sé stessi e portare la propria natura, SHALL
essere riconosciuti dopo aver tolto gli spazi e le maiuscole, e SHALL tornare in
forma canonica.

Un identificativo di agente SHALL diventare un identificativo CORTO leggibile, e
quello completo SHALL sopravvivere altrove: l'etichetta NON SHALL MAI portare
l'identificativo intero. La forma abbreviata della sessione SHALL risolversi
allo stesso modo. Due agenti diversi sullo stesso task NON SHALL collassare in
un'etichetta sola. Il prefisso senza niente dietro SHALL essere l'agente generico.

Un autore a FORMA DI FRASE SHALL leggersi come l'agente; uno a forma di NOME
SHALL essere TENUTO, perché buttarlo via perderebbe un nome vero. Le due soglie
SHALL essere l'intera regola, e ciascuna da sola SHALL decidere. Un autore su più
righe NON SHALL MAI essere un nome, per quanto corto; gli spazi collassati NON
SHALL trasformare una frase in un nome.

Un autore vuoto SHALL essere l'agente, mai un'etichetta vuota; un autore che non è
testo NON SHALL far cadere la card; e NESSUNA etichetta SHALL essere più lunga
dello spazio che la ospita.

#### Scenario: un titolo tagliato a sessanta caratteri
- **GIVEN** un autore che è una frase mozzata
- **THEN** SHALL leggersi come l'agente

#### Scenario: un autore su due righe
- **GIVEN** un autore che contiene un a capo
- **THEN** NON SHALL essere trattato come un nome

### Requirement: TRAY-01 — Nel menu di sistema un gruppo VUOTO non compare

Un gruppo senza righe NON SHALL comparire: una voce che dice zero si legge come
un difetto, non come «niente da fare».

Le colonne di partenza e di arrivo NON SHALL entrare nel menu, e questo SHALL
essere DICHIARATO, non lasciato dedurre.

Il CONTEGGIO SHALL essere di TUTTI, mentre le righe mostrate SHALL essere solo le
prime: sono due numeri diversi e vanno detti come tali.

Ogni riga SHALL portare il PROGETTO: due card omonime su bacheche diverse
capitano.

Il glifo SHALL contare chi aspetta una DECISIONE, non tutto il lavoro aperto.

Un titolo corto SHALL restare intero; uno lungo SHALL essere tagliato su uno
SPAZIO e non a metà parola; una parola sola lunghissima SHALL essere spezzata,
perché tagliata è meglio che sparita. Gli a capo e gli spazi doppi SHALL
diventare uno spazio: una riga di menu è una riga.

#### Scenario: una colonna senza card
- **GIVEN** un gruppo vuoto
- **THEN** NON SHALL comparire nel menu

#### Scenario: un titolo lungo
- **GIVEN** un titolo che non ci sta
- **THEN** SHALL essere tagliato su uno spazio

### Requirement: DURAB-BOARD-01 — Cosa della bacheca sopravvive a un ricaricamento, e DOVE vive

Un ricaricamento NON SHALL far ricominciare da capo il lavoro impostato sulla
bacheca.

SHALL restare, e restare APPLICATO, il filtro di testo. SHALL restare CHIUSO
ciò che era chiuso — i pannelli del cassetto, lo spazio di lavoro — e LARGO ciò
che era largo.

**La bozza del campo di scrittura dei task SHALL restare, e SHALL vivere SUL
SERVER**, non nel browser: una bozza nel browser si perde cambiando dispositivo,
ed è esattamente quando serve.

Sezioni e larghezza della colonna di progetto SHALL restare nella STESSA scheda,
e una SECONDA scheda SHALL EREDITARLE invece di ripartire dal predefinito.

Il file aperto SHALL restare aperto.

#### Scenario: una seconda scheda
- **GIVEN** la colonna configurata nella prima
- **THEN** la seconda SHALL ereditarla

#### Scenario: la bozza del campo di scrittura
- **GIVEN** un ricaricamento
- **THEN** SHALL restare, e SHALL essere stata scritta sul server

### Requirement: DIFFSTAT-01 — La review deve dire COSA si sta approvando

Misurato sulla bacheca vera il 16/08: cinque card in revisione, e su tutte e
cinque il gesto di approvazione senza UN SOLO dato su cosa entrerebbe. Nessun
file, nessuna riga, nessun esito dei controlli.

Una consegna MISURATA SHALL portare i file e le righe fino al task, e la LISTA
SHALL portarli — non solo il dettaglio: si decide guardando la colonna.

**Senza misura SHALL restare NIENTE, non zero.** Una consegna VUOTA ma misurata
SHALL dire zero, e quello zero è un dato.

Una consegna NUOVA NON SHALL ereditare la misura di quella vecchia.

Entrare in revisione SHALL TIMBRARE l'istante, e il timbro SHALL RINNOVARSI a
ogni ingresso, non solo al primo. Ri-scrivere lo stato su una card che è GIÀ in
revisione, e restare in revisione, NON SHALL ri-timbrare. Anche questo istante
SHALL essere portato dalla LISTA.

Con un RIFIUTO la misura e gli esiti dei controlli SHALL CADERE, per entrambe le
strade che rifiutano, e da qualunque colonna si torni indietro: una misura che
sopravvive al rifiuto descrive una consegna che non esiste più.

#### Scenario: una consegna non misurata
- **GIVEN** nessuna misura disponibile
- **THEN** SHALL restare niente, non zero

#### Scenario: un rifiuto
- **GIVEN** una consegna rifiutata
- **THEN** misura ed esiti SHALL cadere

### Requirement: PREVENV-01 — La regola dell'anteprima vive nell'ENVELOPE, non nel thread di chi rivede

Prima, la promozione dell'anteprima scriveva a ogni ingresso in revisione senza
allegati — cioè nel thread di chi deve DECIDERE, che non è chi deve produrre
l'anteprima.

La regola SHALL essere referenziata dal messaggio di avvio e da quello di
ripresa dell'agente — l'envelope è l'unico posto che un agente dispacciato legge
davvero.

La promozione NON SHALL più scrivere quel testo nel thread.

#### Scenario: un ingresso in revisione senza allegati
- **GIVEN** una consegna senza anteprima
- **THEN** NON SHALL essere scritto niente nel thread

#### Scenario: l'avvio di un agente
- **GIVEN** il messaggio di avvio
- **THEN** SHALL contenere la regola dell'anteprima

### Requirement: REVAGE-01 — Da quanto una card aspetta una risposta

La colonna della revisione chiedeva di approvare senza dire DA QUANTO quella
richiesta fosse lì. L'istante di aggiornamento era nascosto apposta, e faceva
bene: si muove a ogni commento e a ogni etichetta, quindi non dice l'attesa.

L'attesa SHALL essere espressa in ore sotto la giornata, e in GIORNI oltre.

Senza istante NON SHALL essere inventata un'attesa, e un istante nel FUTURO NON
SHALL diventare un'attesa negativa o enorme.

#### Scenario: nessun istante
- **GIVEN** una card senza timbro
- **THEN** NON SHALL essere mostrata un'attesa

#### Scenario: un istante nel futuro
- **GIVEN** un timbro successivo ad adesso
- **THEN** NON SHALL produrre un'attesa assurda

### Requirement: EMPTYTHREAD-01 — Il vuoto di un task dice a CHI TOCCA

Fino al 16/08 i thread vuoti dicevano tutti la stessa identica frase, in ogni
colonna: cioè niente. La differenza che conta è fra una card che aspetta TE e una
che aspetta la macchina.

Il vuoto SHALL dire a chi tocca la mossa. I quattro stati SHALL avere QUATTRO
frasi distinte, e uno stato SCONOSCIUTO SHALL tornare alla frase neutra invece di
inventarne una.

La colonna di partenza SHALL nominare il GESTO che sblocca, non solo lo stato:
dire dove si è non dice cosa fare.

Ogni chiave SHALL esistere in ENTRAMBE le lingue.

#### Scenario: uno stato sconosciuto
- **GIVEN** una colonna non prevista
- **THEN** SHALL comparire la frase neutra

#### Scenario: la colonna di partenza
- **GIVEN** un task in attesa di essere messo in lavorazione
- **THEN** SHALL essere nominato il gesto che lo sblocca

### Requirement: KANBAN-66 — Una card che ha GIÀ consegnato non torna in lavorazione quando l'ultimo sottotask si chiude

«Libera ciò che aspettava questo task» vale per un blocco fra pari: quello
aspettava di COMINCIARE. Un padre che ha già consegnato no, e il sistema SHALL
distinguere i due casi invece di trattarli uguale.

Misurato il 28/08/2026: un padre già consegnato E atterrato restava in `review`
solo per il blocco dei sottotask aperti. Chiudere l'ultimo con
`PATCH {status:"done"}` rispondeva 200 e in due secondi il padre passava a
`in_progress` con un agente sopra.

I danni SHALL essere considerati due, e il secondo è quello che non si vede:
l'agente riparte su lavoro già su main dentro un worktree nuovo e vuoto; e il
rimettere in coda azzera `landing_state`, così la card smette di dire di essere
atterrata mentre git continua a dire che lo è.

Le porte che raggiungono il padre da un suo sottotask SHALL essere chiuse
entrambe: il PATCH che chiude il sottotask, e il COMMENTO lasciato su di esso.
Il segno che una card ha già prodotto SHALL essere letto da ciò che il record
già porta — lo scatto della consegna, il verdetto di atterraggio, o la colonna
`review` — senza indovinare.

#### Scenario: si chiude l'ultimo sottotask di un padre atterrato
- **GIVEN** un padre con `landingState` atterrato e un solo sottotask aperto
- **WHEN** quel sottotask passa a `done`
- **THEN** il padre SHALL restare in `review`
- **AND** `landingState` SHALL restare atterrato

#### Scenario: un blocco fra pari continua a sbloccare
- **GIVEN** un task in `todo` che non ha mai consegnato, fermo su una dipendenza
- **WHEN** quella dipendenza si chiude
- **THEN** il task SHALL essere dispacciato come prima

### Requirement: KANBAN-67 — L'anteprima ha uno spigolo che dice da che parte viene la luce

L'anteprima di una card SHALL portare il riflesso di bordo dell'app (`edge-lit`),
lo stesso delle tessere e dei comandi flottanti, e NON una copia a mano del
vestito del composer. Il filo alto SHALL leggere PIU' CHIARO dei lati in
entrambi i temi: e' la sola prova che il riflesso e' stato DIPINTO e non solo
dichiarato, perche' un'ombra `inset` su un elemento rimpiazzato (`img`, `video`)
non dipinge nulla mentre `getComputedStyle` la riporta parola per parola.
Misurato: prima 44/44 in scuro e 232/232 in chiaro, dopo 67/53 e 235/222.

L'anteprima SHALL conservare il proprio confine su qualunque contenuto: una
schermata bianca su una card bianca SHALL restare delimitata. Il bordo del media
NON SHALL essere tolto lasciando solo il riflesso: al 4% quel perimetro chiude
una forma, non ne disegna il confine.

L'anteprima NON SHALL proiettare ombra sulla card che la contiene: la card e'
l'oggetto che galleggia, e un figlio piu' pesante del genitore inverte
l'elevazione.

#### Scenario: una schermata bianca su una card bianca
- **GIVEN** una card con anteprima tutta bianca, in tema chiaro
- **THEN** il confine dell'anteprima SHALL essere distinguibile dal suo interno

#### Scenario: la luce viene da sopra
- **GIVEN** una card con anteprima, in tema chiaro e in tema scuro
- **THEN** il filo superiore SHALL leggere piu' chiaro dei fili laterali
- **AND** i pixel della card sopra l'anteprima SHALL restare piatti

### Requirement: KANBAN-68 — Il fuoco su un filtro resta DENTRO il filtro

L'app ha una sola regola di fuoco (`index.css`, «WHAT HAS THE FOCUS»). Su un
controllo alto 24px un anello disegnato all'esterno sborda dal campo: e' il
bordo segnalato il 29/08.

Il campo dei filtri SHALL portare il contorno sul proprio guscio, una linea
disegnata sopra il suo bordo e mai fuori, con l'alone morbido dell'app. NON SHALL farne
disegnare un secondo al testo che contiene. Il bottone che toglie un token SHALL
avere l'anello dentro la propria forma.

Il contorno SHALL esserci davvero. Toglierlo e basta lascerebbe un
controllo SENZA nessun segno di fuoco, che e' peggio del bordo: la verifica
SHALL misurare entrambe le meta'.

L'affordance da tastiera NON SHALL essere tolta per ottenere il risultato: il
bottone che rimuove un token SHALL restare raggiungibile col Tab e portare il
proprio anello. Un rimedio per sottrazione (`tabIndex=-1`) soddisferebbe le
prime due meta' cancellando questa.

#### Scenario: il campo dei filtri a fuoco
- **GIVEN** il campo dei filtri con un token, messo a fuoco
- **THEN** nessun suo discendente SHALL disegnare un contorno proprio
- **AND** il guscio SHALL portare una linea dentro il proprio bordo

#### Scenario: il bottone che toglie un token
- **GIVEN** quel bottone messo a fuoco
- **THEN** SHALL portare il proprio anello, disegnato dentro la sua forma

### Requirement: KANBAN-69 — I filtri della board sono UN campo, e il campo non contraddice mai la board

La ricerca, la priorita', chi chiude, il genere e l'assegnatario SHALL vivere in
UN SOLO campo. Il filtro per PROGETTO NON SHALL entrarci: ha gia' una ricerca
propria e una striscia di chip in linea.

Il valore dell'input SHALL essere il testo di ricerca, sempre, senza sintassi a
prefissi: la board si restringe scrivendo esattamente come prima.

IL PANNELLO NON SHALL MAI CONTRADDIRE LA BOARD. Le righe SHALL essere sempre
filtrate dallo stesso testo, e il pannello SHALL essere montato solo se c'e'
almeno una riga: lo stato «nessun risultato» e' cosi' IRRAGGIUNGIBILE, perche' un
pannello che dice «niente» sopra una board che si e' ristretta sullo stesso
testo e' una bugia che si legge prima della board. Poiche' una riga puo' stare a
schermo solo PERCHE' la query l'ha prodotta, consumare la query quando la riga
viene scelta e' corretto per costruzione.

A RIPOSO il campo SHALL mostrare il catalogo: cliccandolo, senza aver scritto
niente, SHALL comparire cosa si puo' filtrare, raggruppato. Ogni gruppo SHALL
mostrarne alcuni e dichiarare quanti ne restano: un tetto che tronca in silenzio
si legge come «non c'e' altro». Una query SHALL togliere il tetto — cio' verso
cui si sta scrivendo non puo' essere la cosa nascosta dietro il «+N».

Il cursore da tastiera SHALL partire da NESSUNA riga: con il testo vivo, un
Invio su una riga preselezionata trasformerebbe in token cio' che si sta
scrivendo, e con le righe scelte che restano in lista potrebbe anche TOGLIERE un
filtro gia' acceso.

Ogni token attivo SHALL essere disegnato, e il suo bottone di rimozione SHALL
restare una fermata di Tab: un contatore «+N» toglierebbe i token dal DOM, e una
board ristretta su cinque condizioni si annuncerebbe come una ricerca vuota.

#### Scenario: il catalogo a riposo
- **GIVEN** il campo dei filtri cliccato, senza testo
- **THEN** SHALL mostrare i gruppi con le loro intestazioni
- **AND** ogni gruppo troncato SHALL dichiarare quanti ne restano

#### Scenario: una query che non trova niente
- **GIVEN** un testo che non corrisponde a nessuna voce del catalogo
- **THEN** il pannello NON SHALL essere montato
- **AND** la board SHALL restare ristretta su quel testo

#### Scenario: scegliere una voce
- **GIVEN** una voce raggiunta con le frecce e applicata
- **THEN** SHALL diventare un token
- **AND** il testo SHALL essere consumato

### Requirement: KANBAN-70 — Un'immagine entra nel task da dove il task nasce

Il composer che CREA un task SHALL accettare file: incollando un'immagine
(`paste`), trascinandoci sopra dei file, o dalla graffetta. Il campo che apre un
lavoro non SHALL essere piu' povero del thread della card che ne nasce.

Un incolla di solo testo SHALL restare un incolla di testo. Un trascinamento che
non porta file (una pane del layout, una card della board, una selezione) NON
SHALL essere intercettato: il drag&drop della board SHALL continuare a
funzionare sotto quello degli allegati.

Gli allegati SHALL essere visibili prima dell'invio, uno per uno rimovibili, e
SHALL viaggiare DENTRO la creazione del task: il server li scrive sulla card
prima di dispacciarla, cosi' l'agente che la prende li ha gia' davanti. Il
kickoff SHALL nominare i file allegati alla card, o una descrizione che dice
«come nell'immagine» arriverebbe senza immagine.

Il thread di un task SHALL accettare gli stessi due gesti, incolla e
trascinamento.

#### Scenario: incollo uno screenshot nel composer della board
- **GIVEN** il composer della board con del testo scritto
- **WHEN** ci si incolla un'immagine
- **THEN** SHALL comparire come allegato in attesa, con la sua miniatura
- **AND** il task creato SHALL avere quel file sulla card

#### Scenario: trascino un file sul composer
- **GIVEN** un trascinamento che porta file sopra il composer
- **THEN** il composer SHALL dichiarare che li accetta
- **AND** al rilascio il file SHALL diventare un allegato in attesa

#### Scenario: un trascinamento senza file
- **GIVEN** un trascinamento che non porta file
- **THEN** il composer NON SHALL reagire

### Requirement: BOARD-DRAFT-01 — The card before it exists: the floating composer previews the task in its birth column

While the floating composer of the board holds text or an attachment, the
column the task will be born in SHALL show a ghost of the card: the title cut
the way the create cuts it (the first line, through the same title split the
server applies), the rest of the text as its description, the staged images
by path and the other files by name. Nothing typed and nothing attached SHALL
show no ghost. An attachment alone SHALL still be a card, named after the
file. The ghost SHALL go when the text and the attachments go.

The preview SHALL be computed by the same title split the create uses, so
that what the ghost shows is what the server receives, not an approximation
of it.

> **Why.** Asked on 2026-09-03 (card 058ea722): the composer sits at the
> bottom of the board and the card lands at the top of a column; between
> writing and pressing Enter nothing on the board said WHERE the task would
> go and WHAT it would look like.

#### Scenario: two lines typed
- **GIVEN** the floating composer with "Sidebar spacing" and a second line
- **THEN** the Todo column shows a ghost card titled "Sidebar spacing", with the second line as its description

#### Scenario: an image staged, then the text removed
- **GIVEN** a staged image in the composer and the text cleared
- **THEN** the ghost is still there and carries the image
- **AND** removing the attachment removes the ghost

### Requirement: LIGHTBOX-01 — An attached image opens large with a click, wherever it is attached

A click on an image attached to a task SHALL open the lightbox, from the
thread of the task drawer and from the thumbnail of an image staged in the
floating composer alike; the image thumbnails of the chat keep the same
behaviour (CHAT-02). `Escape` SHALL close it. The lightbox SHALL be ONE
shared surface, not one copy per place an image can be shown.

#### Scenario: the thread of the drawer
- **GIVEN** a task with an image attached, opened in the drawer
- **WHEN** the thumbnail in the thread is clicked
- **THEN** the lightbox opens, and `Escape` closes it

#### Scenario: the staged thumbnail of the composer
- **GIVEN** an image staged in the floating composer
- **WHEN** its thumbnail is clicked
- **THEN** the lightbox opens

### Requirement: PLANTAB-01 — La tab Piano disegna il piano, non il recinto

La tab «Piano» della scheda di un task SHALL rendere il commento del piano come
le altre due superfici che lo mostrano (il thread e la card): il recinto ```` ```question ````
SHALL essere interpretato e non stampato, e il corpo SHALL
passare dal renderer markdown. Il contenitore SHALL spezzare le parole lunghe
invece di scorrere di lato: il piano si legge, non si scorre.

Nessuna parte di questa superficie SHALL essere disegnata dentro un blocco che
non va a capo (`<pre`, `whitespace-pre`): e' la forma che ha riportato lo
scorrimento laterale, e la parola tagliata («legata» per «allegata») e' cio' che
si vedeva.

#### Scenario: il piano si legge nella tab
- **GIVEN** una card con un commento di piano che porta un recinto `question` e prosa markdown
- **WHEN** si apre la tab Piano della scheda
- **THEN** il recinto NON SHALL comparire come testo, e i marcatori markdown SHALL essere resi
- **AND** nessuna parola SHALL essere tagliata da uno scorrimento laterale

### Requirement: STOPCHIP-01 — A closed card wears no failure badge

`dispatchError` is the reason the LAST turn did not reach review, and nothing
clears it when the work is later finished by hand and approved. Measured on the
live board: 44 cards sat in Done wearing a rose "stopped" badge for a turn that
had ended weeks earlier.

A card in `done` NOT SHALL show the stopped badge, whatever `dispatchError` it
still carries. Everywhere else the reason is still true and it SHALL be said.

A LIVE dispatch chip SHALL win over the leftover error: the live chip is the
state of now, the error is the state of a turn that is over.

The rule SHALL live in ONE place: it was written twice, once on the card and
once in the drawer, and two copies of a rule are two rules the day one is fixed.

#### Scenario: an approved card that still carries an error
- **GIVEN** a task in `done` with a non-empty `dispatchError`
- **THEN** the stopped badge NOT SHALL be drawn, on the card or in the drawer

#### Scenario: the same error on an open card
- **GIVEN** the same task in `todo`, `backlog`, `in_progress` or `review`
- **THEN** the stopped badge SHALL be drawn

#### Scenario: a dispatch that is running now
- **GIVEN** a task with a live `dispatchState` and an old `dispatchError`
- **THEN** the live chip SHALL be shown and the stopped badge NOT SHALL be

### Requirement: KANBAN-72 — Un fatto specchiato porta un'ANCORA, una per verso

Una riga del filo scritta da una sessione SHALL poter portare l'ancora del
messaggio che l'ha prodotta: `task_comments.message_id TEXT NULL`, aggiunta con
una migration che fa SOLO `ADD COLUMN` — nessun backfill, nessun indice, nessuna
riga di `task_comments` riscritta. Il DB vivo (`data/topics.db` + `-wal`) SHALL
essere salvato PRIMA che il file di migration esista, come per CHAT-ENV-01. Il
valore SHALL essere l'id del messaggio in streaming al momento della chiamata
(`ctx.isStreaming(sk)?.messageId`), e SHALL
essere scritto da tutti e quattro gli scrittori di sessione: il commento
dell'agent (`comment_task`), la riga `delivery` della consegna
(`update({status:'review', summary})`), la domanda instradata a metà turno e la
nota di sistema che porta le «Ultime parole dell'agent». `addComment` SHALL
accettare `messageId`, `rowToComment` SHALL esporlo come `TaskComment.messageId`,
e l'ancora SHALL arrivare al client SENZA frame nuovi: `task:updated` porta solo
il task, e il pannello rilegge GET /api/boards/:p/tasks/:t (`rowToComment`) a
ogni `bump`, che espone `comments[].messageId`.

Nel verso opposto, la busta di ripresa SHALL portare gli id dei commenti umani che
consegna: `{ kind: 'dispatched-envelope', commentIds?: string[] }`. Gli id SHALL
essere scritti solo su una riga marcata `dispatched` e solo se l'elenco non è
vuoto, e SHALL sopravvivere a ogni passaggio del dispatcher: buffer a turno vivo,
flush a fine turno, attesa di slot. Il TESTO della busta NON SHALL cambiare.

Un'ancora assente NON SHALL essere un errore: il lettore SHALL trattarla come
«nessuna ancora» e disegnare entrambe le righe (KANBAN-73).

MISURA: `bun test server/lib/user-row-marks.test.ts server/services/task-dispatcher.test.ts
server/services/tasks.comment-kind.test.ts server/services/tasks.delivery.test.ts
server/services/tasks.system-delivery.test.ts tests/integration/ultima-prosa-agente.test.ts`
verde con i test nuovi: `userRowMarks` scrive `commentIds` solo con `dispatched`;
`resume` con `commentIds` produce un turno il cui body porta `dispatchedFor`; il
flush di `onTurnEnd` conserva gli id; `addComment({messageId})` fa round-trip in
`rowToComment`; `getLastAgentText` torna l'id della riga giusta saltando i cartelli
⚠️. Il test di task-dispatcher.test.ts:3799 (`Human update on task`) resta
invariato e verde.

#### Scenario: il commento dell'agent porta l'id del suo messaggio
- **GIVEN** una sessione con un turno in streaming il cui messaggio ha id `m1`
- **WHEN** l'agent chiama `comment_task`
- **THEN** la riga di `task_comments` ha `message_id = 'm1'`
- **AND** GET /api/boards/:p/tasks/:t risponde con `comments[].messageId = 'm1'` alla rilettura del pannello

#### Scenario: la busta porta gli id dei commenti che consegna
- **GIVEN** un commento umano `c1` su una card `in_progress` senza turno vivo
- **WHEN** il dispatcher riprende l'agent
- **THEN** la riga `user` scritta in `messages` ha il blocco
  `{kind:'dispatched-envelope', commentIds:['c1']}`
- **AND** il testo della busta è identico a quello di prima

#### Scenario: due commenti bufferizzati a turno vivo escono in UNA busta con due id
- **GIVEN** un turno vivo e due commenti umani `c1`, `c2` arrivati durante il turno
- **WHEN** il turno finisce e la card è `in_progress`
- **THEN** la busta di ripresa porta `commentIds: ['c1','c2']`

#### Scenario: nessun id senza marchio
- **GIVEN** una riga `user` non dispatchata
- **WHEN** `userRowMarks` riceve `commentIds` non vuoto e `dispatched: false`
- **THEN** nessun blocco `dispatched-envelope` viene scritto

#### Scenario: il reject con testo scrive UNA riga e la ancora
- **GIVEN** una card in review con agent
- **WHEN** la persona rimanda indietro con un testo
- **THEN** `task_comments` contiene UNA sola riga con quel testo (dedupe autore+testo)
- **AND** `review_comment` è conservato
- **AND** la busta di ripresa porta l'id di quella riga

### Requirement: KANBAN-73 — Conversazione leggibile e dettagli della sessione espandibili

La conversazione della card SHALL essere una funzione PURA dei commenti del filo e
dei messaggi della sessione (`mergeTaskTimeline(comments, msgs, {status,
pinnedDeliveryId}, prev)`), testata senza DOM, senza nessun predicato testuale sul
contenuto. Le regole SHALL essere applicate in quest'ordine:

1. Una riga `user` con blocco busta E `commentIds` → NASCOSTA. Una busta senza
   `commentIds` → riga collassata. Un `user` senza busta → bolla della persona.
2. Una tool call specchiata (`mcp__topics__comment_task`,
   `mcp__topics__update_task`, `mcp__topics__ask_user_question`, inclusi i nomi
   nativi senza prefisso) SHALL essere
   tolta dalla riga SOLO se esiste un commento con `messageId === msg.id`. Senza
   ancora la tool row SHALL restare: una domanda `ask_user_question` non
   instradata SHALL vedersi e rispondersi dal suo modulo nella conversazione. Una
   riga rimasta senza contenuto, ragionamento e tool SHALL essere scartata.
   Tool in attesa, in esecuzione o falliti e messaggi ancora in streaming SHALL
   restare anche se lo stesso messaggio ha già prodotto un altro commento.
   Lo strip SHALL riguardare solo tool riusciti o senza stato nei registri legacy.
3. Le corse di tool consecutive SHALL essere fuse («N azioni») prima della
   fusione con i commenti.
4. L'ordine SHALL essere per istante; a parità SHALL venire prima il commento; un
   commento con `messageId` SHALL essere disegnato SUBITO DOPO quel messaggio,
   qualunque sia l'orologio. La riga `partial` SHALL essere l'ULTIMO MESSAGGIO
   della sessione; i commenti ancorati a lei SHALL seguirla, subito dopo; la riga
   live (`task-session-live`) SHALL venire dopo di loro.
5. Su una card `done` la `delivery` appuntata nella banda SHALL essere ESCLUSA
   dall'elenco. La nota con le «Ultime parole dell'agent» SHALL restare in elenco e
   NON SHALL piegarsi.
6. Un item il cui commento o messaggio è lo stesso riferimento di prima SHALL
   essere lo stesso oggetto, salvo cambiamenti delle informazioni derivate.
7. Un turno concluso già rappresentato da commenti di conversazione o consegne
   ancorate SHALL mostrare una riga «Dettagli sessione»
   espandibile. Testo e azioni originali SHALL restare consultabili aprendola,
   senza montare i renderer del dettaglio mentre è chiusa. Se non ci sono
   tali commenti ancorati, la risposta finale SHALL restare visibile; progress e gruppi contigui
   di azioni concluse e ragionamento SHALL essere richiudibili, nel loro ordine.
   Note di servizio, stato o revisione SHALL conservare l'ordine senza far
   considerare rappresentata la risposta. Richieste di input, errori del turno e allegati SHALL restare visibili;
   il lavoro tecnico in streaming segue il requisito 15.
8. L'anteprima della consegna NON SHALL duplicare un'immagine già nella
   conversazione né aprire automaticamente lo stesso file nel workspace. Un
   allegato della card assente dal filo SHALL avere un riferimento apribile nel
   filo. L'apertura normale SHALL mostrare una sola conversazione, anche con
   preferenze precedenti che tenevano aperti descrizione e workspace. Il dettaglio
   tecnico espandibile SHALL restare nel punto del turno a cui appartiene.
9. Una nota `delivery` senza allegati, link markdown o domande, successiva a una
   risposta dello stesso agente con lo stesso `messageId`, SHALL essere
   espandibile come «Nota di consegna» nel suo punto della conversazione.
   L'incipit SHALL restare visibile anche a nota chiusa, per non nascondere
   l'esito dietro la sola etichetta. Il testo completo SHALL restare consultabile. Senza questa correlazione,
   o se costituisce la consegna fissata di un task concluso, SHALL restare visibile.
10. I passaggi di stato e le brevi note del sistema SHALL essere centrati nella
    conversazione, distinti dalla voce dell'agente a sinistra e dalla persona a
    destra. Autore, ora e motivo SHALL restare consultabili anche su touch; un
    motivo lungo NON SHALL dipendere dal solo tooltip. La riapertura SHALL avere
    un segno compatto con chi e quando, senza una banda che ripeta la cronologia.
11. Nel dettaglio di una review agente, il pulsante accanto al testo e Invio
    SHALL inviare la stessa correzione all'agente, inclusi gli allegati. La
    decisione «Rimanda indietro» SHALL comparire una sola volta in «Consegna»;
    il composer SHALL inviare la correzione con lo stesso pulsante iconico della chat.
    La nota che non riprende l'agente SHALL restare un'azione secondaria esplicita.
    Il campo SHALL avere un nome accessibile e crescere fino a un'altezza limitata
    per rendere rileggibile una correzione su più righe.
    I controlli di risposta e decisione SHALL conservare contrasto testuale AA
    nei temi chiaro e scuro, con gli stessi colori semantici della card.
12. Una nota di consegna dello stesso autore agente e dello stesso `messageId`
    NON SHALL rendere inutilizzabile la domanda che la precede. Una risposta
    umana, altra prosa o un altro messaggio SHALL interrompere questo recupero.
    La domanda corrente SHALL offrire le risposte nel filo, una sola volta;
    le domande precedenti SHALL restare storia consultabile.
13. La preview SHALL usare lo stesso composer floating della chat per superfici,
    bordo, angoli, spaziatura e controlli. Il campo e i pulsanti SHALL stare sopra
    lo scorrimento, con spazio finale misurato sulla loro altezza: l'ultimo
    messaggio e le risposte NON SHALL finire coperti. Il layout SHALL adattarsi
    al drawer stretto, alla vista larga e al telefono senza overflow orizzontale.
14. «Consegna» SHALL essere accessibile accanto a «Dettagli»: raccoglie evidenze,
    file, verifiche e decisioni del task, senza trasformare il composer in una
    seconda barra di stato. I comandi di sessione SHALL comparire una sola volta.
15. Un tool attivo NON SHALL aprire tutta la traccia tecnica nella conversazione.
    Lavoro tecnico, ragionamento e aggiornamenti intermedi del turno attivo SHALL
    essere consultabili nel dettaglio della sessione, chiuso inizialmente.
    Le richieste di input, gli errori e gli allegati SHALL restare visibili;
    la risposta finale senza un commento equivalente NON SHALL andare persa.
    Il dettaglio NON SHALL montare i renderer dei tool quando è chiuso.

#### Scenario: correggere dalla conversazione
- **GIVEN** una review agente con domanda, poi una nota di consegna dello stesso messaggio
- **THEN** la domanda è ancora rispondibile, gli eventi sono centrati e la sessione è richiudibile
- **WHEN** la persona scrive una correzione e usa il pulsante di invio oppure Invio
- **THEN** testo e allegati seguono la stessa via verso l'agente; «Nota» salva invece senza riprenderlo

#### Scenario: conversazione al centro con consegna illustrata
- **GIVEN** un task con descrizione lunga e la stessa immagine in preview e sessione
- **WHEN** viene aperto senza richiesta esplicita di una superficie
- **THEN** titolo e conversazione sono visibili, l'immagine compare una volta,
  i dettagli del task sono chiusi e il workspace non è montato
- **WHEN** l'utente apre il workspace e poi torna alla conversazione
- **THEN** ritrova messaggi e dettagli della sessione nello stesso filo, senza
  alterare lo stato condiviso delle tab

Il modo di sbagliare SHALL essere una riga in più, MAI un dato perso. Un dettaglio
chiuso SHALL essere sempre indicato e riapribile dalla tastiera. La lista
vuota SHALL mostrare la frase di EMPTYTHREAD-01 per lo stato della card, anche se
la card ha un topic.

MISURA: `bun test client/src/components/Board` — `taskTimeline.test.ts` copre le
regole 1-6 e il chip derivato (KANBAN-74); `dispatchedEnvelope.test` copre
`envelopeCommentIds`; ThreadRuns.test.tsx:132-140 resta verde. e2e DRAWER-05: un
commento agente seminato con `messageId` sta subito sotto il suo messaggio e la
tool row `comment_task` non è disegnata; un messaggio con `ask_user_question` in
`waiting_for_input` SENZA commento instradato mostra il `ToolInputForm` nella
colonna; la busta con `commentIds` NON compare. BOARD-03b (`board.spec.ts`) resta
verde.

#### Scenario: il commento ancorato si disegna una volta, subito dopo il suo passo
- **GIVEN** un messaggio assistant `m1` con una tool call `mcp__topics__comment_task`
- **AND** un commento `c1` con `messageId = 'm1'` e `createdAt` più vecchio di `m1`
- **THEN** la conversazione ha `m1` senza la tool row e `c1` subito dopo `m1`

#### Scenario: il commento ancorato alla riga in streaming la segue, e la riga live viene dopo
- **GIVEN** una riga assistant `partial` `m9` e un commento `c9` con `messageId = 'm9'`
- **THEN** l'ordine è `m9`, `c9`, riga live

#### Scenario: senza ancora restano entrambe le righe
- **GIVEN** un messaggio assistant `m2` con `mcp__topics__comment_task`
- **AND** un commento `c2` con `messageId = null`
- **THEN** la tool row di `m2` resta e `c2` è ordinato per istante

#### Scenario: la domanda non instradata si risponde dalla conversazione
- **GIVEN** un messaggio con `ask_user_question` in `waiting_for_input` e nessun commento con quell'ancora
- **THEN** la conversazione mostra il modulo della domanda
- **AND** rispondere lì chiude il rendez-vous senza un reject

#### Scenario: la busta con id non si vede, quella senza è una riga collassata
- **GIVEN** una riga `user` busta con `commentIds: ['c1']` e una riga `user` busta di kickoff senza id
- **THEN** la prima non compare
- **AND** la seconda è una `DispatchEnvelopeRow` collassata

#### Scenario: la delivery appuntata non si dipinge due volte
- **GIVEN** una card `done` con una riga `delivery` `d1` appuntata nella banda
- **THEN** `d1` non è nell'elenco della conversazione

#### Scenario: stabilità per riferimento
- **GIVEN** una proiezione precedente `prev` e gli stessi oggetti commento/messaggio
- **THEN** ogni item invariato è lo stesso oggetto di `prev`

### Requirement: KANBAN-74 — «Consegnato» e «in coda» si DERIVANO dalla busta, mai si scrivono

Lo stato di consegna di un messaggio umano SHALL essere derivato a ogni lettura
dalle buste della sessione, e SHALL essere mostrato come chip sotto la bolla della
persona:

- **consegnato** — esiste una busta che porta il suo id in `commentIds`; il chip
  SHALL portare il link al messaggio;
- **in coda** — nessuna busta porta il suo id, nessuna busta è più recente del
  commento, e la card è `in_progress` o `todo`;
- **niente** — altrimenti.

Nessun processo SHALL scrivere questo stato nel filo (KANBAN-36). Un riavvio che
perde il buffer NON SHALL lasciare una promessa: la busta di continuazione, più
recente del commento, fa cadere il chip da sola.

MISURA: `taskTimeline.test.ts` copre i tre casi e il riavvio (busta più recente
senza l'id → nessun chip). e2e DRAWER-05: steer scritto nel composer durante un
turno vivo → bolla grigia con chip «in coda»; dopo `stream:end` e la ripresa il
chip dice «consegnato». i18n `board.task.delivered` / `board.task.queuedForTurn`
in it/en.

#### Scenario: in coda, poi consegnato
- **GIVEN** un turno vivo su una card `in_progress`
- **WHEN** la persona scrive nel composer
- **THEN** la bolla porta il chip «in coda»
- **WHEN** il turno finisce e la busta di ripresa porta il suo id
- **THEN** il chip dice «consegnato» e punta al messaggio

#### Scenario: il riavvio non promette niente
- **GIVEN** un commento `c1` mai portato da una busta
- **AND** una busta di continuazione con `timestamp > c1.createdAt` senza `commentIds`
- **THEN** `c1` non porta nessun chip

#### Scenario: una card done non ha code
- **GIVEN** un commento umano su una card `done` senza busta
- **THEN** nessun chip

### Requirement: KANBAN-75 — Il tetto sa contare gli agenti O dare a Topics una fetta del PC, e sono due domande diverse

Il freno globale del dispatch SHALL avere DUE modalità, e la scelta fra le due
SHALL essere esplicita e persistente per macchina (riga riservata
`board_settings['*']`, la stessa del tetto di oggi).

1. **Per numero** (`count`) — quella di sempre, e SHALL restare il DEFAULT:
   quanti agenti insieme (`auto`, numero fisso, nessun tetto).
2. **A budget** (`resources`) — UNA manopola: «Topics può usare il N% di ciò
   che è libero» (default 60%). La percentuale SHALL valere su ENTRAMBI gli
   assi: tetto di CPU = `N% × core` in core-unità, tetto di RAM = `N% × RAM`, e
   dentro quel tetto la parte usabile è la quota del libero (sotto).
   In questa modalità il tetto NUMERICO non si applica: è l'alternativa, non un
   secondo freno sovrapposto.

**COSA SI MISURA: il nostro albero, non il carico della macchina.** La misura
SHALL essere l'uso dei processi di Topics — server, sidecar, ponte PTY, ogni
agente e i suoi figli (tsc, eslint, bun test, vite, il Chromium degli e2e) —
campionato per differenza di CPU, mai un load average. Il `load1` descrive
soprattutto le app di chi sta al computer e non dice quanto stiamo prendendo noi.

**IL BUDGET È UN TETTO, NON UN DIRITTO, E LA QUOTA È SUL LIBERO.** L'usabile
SHALL essere `min(N% × core, N% × (core − CPU altrui))`, e per la memoria
`min(N% × RAM, memoria nostra + N% × memoria libera)`: chi non è di Topics tiene
sempre la sua fetta di ciò che avanza, quindi la parte che lasciamo cresce con
quella che gli altri prendono (deciso il 14/09/2026). La CPU altrui entra
smussata sulla mediana delle ultime letture, perché un picco di un secondo non
chiuda la porta. Su una macchina ferma usabile e tetto coincidono; su una
macchina occupata da altri la nostra fetta si stringe, e l'interfaccia SHALL
dirlo invece di promettere un numero che nessuno può avere.

**AMMISSIONE UNA ALLA VOLTA, CON ISTERESI.** Si ammette UN agente alla volta, e
solo se `uso + costo stimato di un agente ≤ usabile`; il costo SHALL essere la
MEDIANA degli ultimi misurati, mai una costante. «Una alla volta» SHALL valere
per TUTTO il dispatcher e per ogni porta: fra due partenze passano almeno 9
secondi (`ADMISSION_SPACING_MS`), che la partenza sia un dispatch nuovo, una
ripresa (riavvio, rifiuto in review, risposta a una domanda) o venga da un'altra
board. Un resume che trova la rampa chiusa aspetta nella coda delle attese di
slot, col chip `queued` e senza nota nel thread. Il giro di `reconcile` SHALL
essere uno solo alla volta: chi arriva a giro in corso riceve quel giro. Prima la
rampa era un contatore del singolo `tick(progetto)`: tre board ammettevano tre
card per giro, tre giri sovrapposti ne prendevano tre, e un riavvio con sedici
turni tagliati ne faceva ripartire dodici nello stesso istante. Una volta trattenuta, la coda
SHALL ripartire sotto l'80% del budget e non alla soglia stessa: fra un dispatch
e la lettura che lo vede passano secondi, e senza quel salto la coda si svuota
tutta contro una misura vecchia (misurato il 07/09/2026: otto card in un tick a
load 12 su 12 core, e dieci minuti dopo load 155 con 13,4 GB di swap).

**IL PREZZO DELLA MEMORIA È QUELLO DI UNA CARD, E SI TIENE PER TUTTO IL TURNO.**
Il costo in memoria di un agente SHALL essere la mediana dei picchi delle ultime
9 card, e il picco di una card è il footprint massimo dell'albero di processi dei
suoi check pre-review in un giro, un numero per card. Non il footprint delle
sessioni: col runtime nativo una card non ha un processo suo, e i suoi tool e i
suoi check sono figli del server, quindi la mediana girava sui terminali della
persona e restava sul pavimento mentre un `test:unit:shards` teneva 11 GB. Senza
campioni (dopo ogni riavvio del server) una card vale 4 GB, con un tetto di 6.
La prenotazione degli agenti ammessi SHALL durare 90 secondi sull'asse CPU e
TUTTO il turno sull'asse memoria: i cancelli di un agente arrivano da due a sei
minuti dopo la partenza (mediana 160 s, misurata il 14/09/2026), e una
prenotazione che scade prima fa entrare la coda contro una lettura che sta per
cambiare. Sul rigioco di quella notte (24 GB liberi, 20 card, quota 80%) erano
20 partenze in 4 minuti; con prezzo e prenotazione sono al massimo 5 in 5 minuti.

**IL CONTROLLO DINAMICO: si congela l'eccesso.** Rifiutare il prossimo agente non
fa niente per una macchina che è già oltre. Quando l'uso supera il budget per DUE
letture di fila SHALL essere congelato (SIGSTOP all'albero) UN solo bersaglio per
lettura, dal meno costoso da perdere: i check runner, il più recente per primo.
Si scongela (SIGCONT) in ordine inverso dopo due letture sotto il 70% del budget.
NON SHALL essere congelato niente altro: server, sidecar, ponte PTY e i browser
dell'utente restano vivi sempre. Un check congelato SHALL fermare anche il PROPRIO
orologio, perché un'attesa nostra non è uno stallo, e SHALL essere detto nel
thread della card («congelata per carico, riprende da sola»).

Finché un check di una card è congelato, nessuna card nuova SHALL partire su
questa macchina: il posto liberato è suo. Il comando di una chat fermato dallo
stesso controllo NON SHALL trattenere la coda: sopra il budget ce n'è sempre uno
fermo, e la coda non ripartirebbe più.

**La lettura del controllo è SOLO la CPU, e la memoria NON SHALL congelare
niente** — con l'unica eccezione di KANBAN-85, che sotto swap sostenuto congela
un COMANDO di un agente (mai una corsa di check, mai un CLI) con regole sue di
scongelamento, di durata e di registro. Il 15/09/2026 si è provato l'asse memoria (il peggiore fra la CPU sul
budget e il pavimento sulla memoria libera), perché sotto thrash la CPU legge
quasi zero, e un congelamento per memoria non ha via d'uscita: un SIGSTOP non
restituisce la memoria che l'albero congelato tiene, quindi la lettura che l'ha
congelato non rientra da sola, e il congelamento ferma anche la scadenza del
check e il timer di `slot.ts` nello stesso albero. Misurato col governatore
vero: due corse congelate a 5,5 GB restavano congelate dopo 1080 letture, e
dopo altre 1080 a 8,0 GB, sopra il pavimento a cui il dispatcher ammette. Due
corse congelate tengono entrambe le corsie del cancello dei check, nessuna card
viene più misurata e il freno non si apre mai, contro la regola che ogni freno
fallisce aperto. Le leve della memoria sono l'attesa PRIMA che un check parta
(KANBAN-15), che ha un limite, e sotto swap sostenuto l'interruzione del giro di
check più giovane (KANBAN-15), che uccide invece di congelare. Un check
congelato per la CPU SHALL scongelarsi quando la CPU scende, qualunque cosa
dica la memoria.

I CLI DEGLI AGENTI non si congelano con un segnale, ed è una decisione: un CLI
fermato a metà stream API può perdere la connessione, e la CPU non è lì — con otto agenti in
volo gli agenti stessi valevano il 5,7% della macchina mentre i loro cancelli
tenevano il resto. Quello che li trattiene è l'ammissione.

**L'ECCEZIONE, e sta nel contratto.** A zero agenti vivi si ammette SEMPRE, per
quanto carica sia la macchina, e il verdetto lo DICHIARA (`firstAgentExempt`).
Senza, chi lavora sul proprio Mac tiene il budget superato da solo, la coda non
parte mai, e il modo in cui lo si scopre è che qualcuno guarda dodici card ferme
e conclude che il dispatcher è rotto. «Zero» SHALL contare anche le corse di
check pre-review in volo: una coda ferma dietro uno shard da 11 GB non è una coda
che non parte mai, parte quando lo shard finisce.

**Il pavimento resta sopra a tutto.** `dispatchResourceBlock` (disco e RAM sotto
il pavimento) vale in ENTRAMBE le modalità e vince sul budget: un disco pieno non
si riassorbe da solo, il carico sì. Per questo il motivo di coda del budget è un
tipo A SÉ (`resource_pressure`, tono `waiting`) e non il pavimento
(`resource_floor`, tono `stalled`): il primo riparte da solo, il secondo aspetta
una persona, e chiamarli con la stessa parola è la bugia che il chip esiste per
non dire. Lo stesso motivo SHALL comparire su una card In corso il cui `resume`
è trattenuto da pavimento, spesa delle 24 ore o budget (chip `queued`): il motivo
SHALL viaggiare anche sulla riga (`dispatch_error`), e un «in coda» senza perché
su una card che non partirà è la stessa bugia in un'altra colonna. Quel motivo
SHALL essere il blocco della SUA attesa, scritto da `resume` quando la trattiene e
creduto solo finché la riga dice la stessa frase, MAI il blocco pubblicato dal
tick: il tick gira solo sulle board con todo in coda ed esce prima di pubblicare a
board in pausa, quindi svuotata la coda a mano o messa in pausa la board il
blocco pubblicato resta un pavimento rientrato. Il resume trattenuto solo dal
tetto, quello che parte e ogni altra scrittura del chip lo tolgono. Non dice
l'interruttore: `resume` rivaluta la sua attesa a ogni giro anche a dispatch
spento, e riparte appena il blocco rientra.

Quella scrittura SHALL avvenire solo quando l'attesa CAMBIA: un altro tipo di
blocco, oppure altre parole a numeri esclusi. Per il pavimento della macchina le
parole non contano, conta la risorsa (Memoria, Disco): un episodio di memoria
passa per tre frasi («sotto il pavimento», «tenuti per chi parte», «in
risalita»), e con l'isteresi il compositore passa dall'una all'altra proprio a
6,0 GB, dove oscillavano le letture del 15/09. La stessa attesa con un'altra
lettura o un'altra di quelle frasi SHALL rinfrescare riga e chip al massimo una
volta ogni 60 secondi. Il 15/09 ogni
ritentativo (ogni 5-6,75 s) riscriveva `dispatch_error` con i GB del momento
(5,7, 5,9, 6,0), toccava `updated_at` e mandava `task:updated` a ogni client:
sette card ferme facevano circa 70 frame al minuto, e ognuno rifaceva l'albero
dell'app e il menu della barra. Saltata la scrittura resta intatto anche il tipo
dell'attesa, perché la card lo crede solo finché combacia con la frase della riga.

Il pavimento di memoria SHALL leggere una FINESTRA, non un istante: la lettura
più bassa degli ultimi 2 minuti (`server/services/mem-signal.ts`, un campione ogni
10 s sul battito del dispatcher). Il 15/09/2026 si è riaperto tre volte su una
lettura sola (14,5 GB con 12 GB di swap, poi 10,4 fra due 5,5) e si è richiuso
entro 19-115 s. La finestra SHALL essere vuota al boot, e un buco di più di 30 s
fra due campioni (il loop fermo, succede solo sotto thrash) SHALL svuotarla: a
finestra non piena la coda aspetta, e la card dice da quanti secondi misura. Fuori
da macOS la memoria non si misura e il pavimento di memoria non trattiene.

La riga SHALL essere una sola nei due versi, e il tempo è l'isteresi: si ferma
appena il minimo dei 2 minuti scende sotto la riga, riparte solo quando l'intera
finestra resta sopra. La riga è il pavimento quando niente di nostro è sulla
macchina, e il pavimento più il prezzo di una card quando c'è un turno locale in
volo o una corsa di check: questa macchina legge 6,1-11,7 GB senza lavoro di
Topics, e «pavimento più prezzo» (10-12 GB) terrebbe ferma per sempre una board
vuota. La prenotazione per la VITA del turno SHALL contare una volta sola: in
modalità «per risorse» la tiene l'asse del budget (che legge anch'esso il minimo
della finestra, non l'istante), e il pavimento non aggiunge niente; in modalità
«per numero» il pavimento è l'unico freno di memoria e aggiunge il prezzo di ogni
turno locale in volo. Contata su tutti e due gli assi, un turno in volo portava la
riga a 6 + 4 + 4 = 14 GB, sopra ogni lettura di questa macchina.

La frase del pavimento, che va nel log e nel thread della card, SHALL cominciare
con «Memoria», SHALL dire la lettura più bassa degli ultimi 2 minuti, «sotto il
pavimento» solo quando quella lettura è sotto il pavimento, i GB che servono per
una card in più quando è sopra il pavimento ma sotto la riga, la memoria tenuta
per gli agenti al lavoro solo quando il pavimento la conta, e che riparte quando
la memoria resta sopra la riga per 2 minuti di fila. Il prezzo citato è quello che
il cancello usa. Le frasi sono un solo episodio: «coda ferma» si scrive una volta.
La riga del log del riavvio SHALL contare le riprese partite davvero e, a parte,
quelle rimaste in attesa di un posto.

Ogni 60 secondi, anche a board ferma, il server SHALL scrivere nel suo log una riga
`[memsig]` con lettura, minimo dei 2 minuti, copertura, swap-in al secondo, debito
di memoria al minuto, compressore, swap usato, TOTALE DEL FILE DI SWAP
(`swapTotalGB`) e QUOTA OCCUPATA (`swapPct`), carico, verdetto di swap, turni in volo, corse di check, l'albero di
check più pesante e CHI TIENE LA MEMORIA fuori da Topics (`altri`, `-` quando non
c'è niente da dire): non decide niente, è lo strumento con cui si misurano le
soglie e l'esito. Un termine che entra nel verdetto e non compare nella riga non
si può misurare, quindi non si può nemmeno tarare: il totale c'è perché è il
DENOMINATORE della quota, e per 869 righe il log ha scritto solo `swapUsedGB`,
lasciando indistinguibili una macchina che si riempie e macOS che le ha aggiunto
un file da 1 GB sotto.

Lo swap SHALL dirsi SOSTENUTO solo quando, su 60 secondi di campioni, le pagine
rilette dal disco sono almeno 10 al secondo E vale almeno una fra: il debito di
memoria (compressore più swap usato) cresce di almeno 0,5 GB al minuto, OPPURE il
file di swap è occupato per almeno il 90% del suo totale. Le pagine rilette da
sole non separano il recupero (65/s alle 11:23 del 15/09, debito in calo) dal
thrash (12,8-33,6/s alle 14:06, debito +8,8/+14 GB al minuto); lo swap usato sta
nella somma perché un compressore saturo sposta segmenti su disco.

**IL SOFFITTO È LA SECONDA PORTA, e senza di essa il thrash STABILE passa per
calmo.** Il solo termine del debito chiede che il debito CRESCA, ma con lo swap
pieno il debito non può più crescere: oscilla intorno a zero, e lo stato peggiore
che la macchina raggiunge è proprio quello che la regola lascia passare. Misurato
sul server vivo il 16/09/2026 fra le 11:50 e le 12:35, una riga `[memsig]` al
minuto:

    swapin/s 170,1 debito +0,7 swap usato 14,8 -> sostenuto
    swapin/s 167,7 debito -1,7 swap usato 15,2 -> CALMO
    swapin/s  64,1 debito -1,2 swap usato 15,4 -> CALMO
    swapin/s  36,3 debito -0,1 swap usato 15,3 -> CALMO
    swapin/s  27,8 debito +0,1 swap usato 15,1 -> CALMO

Undici righe di quei 40 minuti rileggevano almeno 10 pagine al secondo e solo DUE
sono state giudicate sostenute: il freno dei check e il congelamento non potevano
scattare proprio quando servivano. Il totale era già nella stessa lettura che il
codice fa (`sysctl -n vm.swapusage` stampa `total` accanto a `used`) e veniva
buttato.

**0,90 È PROVVISORIA E NON È MISURATA**, e va detto perché la prima stesura di
questo requisito affermava il contrario. Il `total` non è mai stato nel log: per
869 righe `[memsig]` ha scritto `swapUsedGB` da solo, quindi le quote qui sopra
sarebbero `usato / 16384`, un denominatore SUPPOSTO e non letto. E si muoveva: 39
di quelle 869 righe stampano `swapUsedGB` SOPRA 16,384 — fino a 17,2 GB alle
12:46:59, undici minuti dopo l'ultima riga della tabella — quindi a quel punto
macOS aveva già allargato il file ad almeno 17408 MB, e `/System/Volumes/VM`
tiene file da esattamente 1 GiB: il denominatore si muove a scatti da 1 GB, che a
15 GB usati valgono 5,5 punti di quota contro gli 0,3 punti di margine della riga
più bassa. Se il diciassettesimo file fosse già esistito alle 12:22, quelle
cinque righe leggerebbero 85,0-88,5% e la porta non si aprirebbe su nessuna. La
quota SHALL quindi essere tarata sulle righe `[memsig]` con `swapTotalGB` dopo
qualche giorno di log, e fino ad allora vale 0,90 perché in OR il primo termine,
che è largo, regge da solo il peso della porta: una macchina sana deve prima
provare un minuto intero a 10 pagine/s (una board in salute ne legge 0,04-3;
anche su questo Mac malato 49 righe su 60 restavano sotto 10).

**QUANTO COSTA LA PORTA**, contato su tutte le 874 righe del log vivo che
portano i tre campi (denominatore supposto a 16384): la sola AND ne chiamava
sostenute 68, l'OR ne chiama 170. Contro «almeno 50 pagine/s rilette» come
definizione del thrash che il guasto nomina, la precisione va dal 44% al 32% e il
richiamo dal 39% al 70%, e l'episodio ininterrotto più lungo passa da 4 minuti a
19 — per questo il freno dei check ha ora una via d'uscita. In quel log non ha
trattenuto nulla: tutte le 874 righe stampano `inFlight=0 checkRuns=0`, cioè nei
minuti per cui la porta è stata scritta non c'era né una corsa di check da
frenare né un albero da congelare; la board era ferma a monte, sul pavimento
delle ammissioni.

**QUELLO CHE ANCORA NON PRENDE**: 23 righe fra 50 e 438 pagine/s stanno SOTTO la
quota (12,3-14,7 GB usati) e restano calme, compreso il minuto più pesante di
tutto il log (438,6 pagine/s alle 08:43:02, debito +0,0). Un terzo termine sulle
sole pagine rilette le prenderebbe e NON SHALL essere aggiunto finché non esiste
una lettura di una macchina SANA sopra le 10 pagine/s: sarebbe una seconda soglia
non tarata a reggere la prima.

**UN DEBITO IN CALO NON METTE IL VETO AL SOFFITTO**, ed è una decisione, non una
dimenticanza. I due minuti che somigliano di più a un recupero — le 12:22 a -1,7
GB/min e le 12:48 a -4,1 — stanno DENTRO un episodio che la sola AND chiamava già
sostenuto nel minuto prima E in quello dopo (12:21 +0,7 a 170,1/s, 12:46 +1,7 a
284,0/s, 12:49 +0,8 a 171,7/s): un compressore che perde 4,5 GB in un minuto lì è
un processo che muore sotto la pressione, non la pressione che finisce. Il
recupero che è davvero recupero si legge SOTTO la quota e resta calmo per la
quota stessa (11:23 del 15/09: 65 pagine/s al 65,8% del file).

I DUE TERMINI SI DANNO IL CAMBIO, ed è il motivo per cui nessuno dei due
basta da solo: quando macOS ALLARGA il file di swap il totale sale, la quota
scende sotto il soffitto e nello stesso momento `used` cresce, cioè parla il
termine del debito; quando la crescita si ferma perché non c'è più niente da
allargare, il debito si appiattisce e la quota è al soffitto. Swap disattivato
(`total = 0`), riga illeggibile o primi campioni dopo un riavvio SHALL lasciare la
quota a «non lo so», che non è zero e non è uno: il termine non vota e la regola
torna a essere quella del debito. Usato e totale SHALL venire dalla STESSA
lettura, perché una quota costruita su due letture si muove per un motivo che non
è la macchina che si riempie.

Il livello di pressione del kernel NON SHALL essere usato: è un rapporto del
compressore, e i picchi del 10/09 e del 15/09 stavano al livello 1. Le soglie sono
provvisorie, e l'esito si misura sulle righe `[memsig]` e `[LAG]` 72 ore dopo il
land.

**UNA CODA FERMA DEVE DIRE CHI TIENE LA MEMORIA.** Il server SHALL misurare, con
UNA sola lettura di `/bin/ps` ogni 60 secondi sul battito che scrive già
`[memsig]` e MAI una per card, la memoria sommata per FAMIGLIA di processi,
ESCLUSI quelli di Topics, e SHALL mostrarne le prime tre: nella riga
`[memsig]` sempre, e in coda alla frase del pavimento quando la coda è
trattenuta per memoria. Il 16/09/2026 sette card sono rimaste ferme per ore con
il chip «Memoria quasi finita: la lettura più bassa degli ultimi 2 minuti è 4.1
GB, sotto il pavimento di 6 GB» mentre a tenere la memoria erano l'app Claude
(~8 GB su tre finestre), Dia (2,6 GB) e un `next-server` acceso da 14 ore (2,9
GB): una coda ferma per ore senza una via d'uscita leggibile, e il proprietario
che chiede due volte «attento al carico» senza poter agire.

La somma SHALL essere di `phys_footprint` e non di memoria residente, con `rss`
solo dove il kernel non risponde per quel pid: misurato il 16/09/2026 sulla
famiglia Claude viva, 7,01 GB residenti contro 10,88 GB di footprint sugli stessi
33 processi (+55%). Il Monitoraggio Attività mostra il footprint, quindi una card
che dicesse 7,0 GB nominerebbe un numero che il proprietario non trova da nessuna
parte sul suo schermo — e `rss` legge PICCOLO proprio mentre un albero fa thrash,
che è l'unico momento in cui questa frase viene stampata. È la stessa FFI
(`procFootprintKB`) che la flotta chiama già: nessun fork in più.

La voce SHALL portare il nome dell'APP e mai il nome crudo del processo: il
bundle `.app` PIÙ ESTERNO, perché macOS annida gli helper di un'app Electron in
un `.app` loro («Claude», non «Claude Helper (Renderer)», e non tre voci per una
sola app). Il pid RESPONSABILE SHALL essere chiesto SOLO per un servizio XPC, che
è ciò per cui esiste: senza di esso i processi WebContent delle NOSTRE pane
browser si leggono come una famiglia altrui e la frase accuserebbe il
proprietario di memoria che tiene Topics, ma chiesto su OGNI riga di `ps`
(risponde per 600 pid su 901) darebbe il nome del processo altrui a chi l'ha
lanciato: misurato il 16/09, `next-server` è responsabile al gateway di Jarvis e
finiva contato in una famiglia chiamata `index`, cioè il processo che la frase
esiste per nominare usciva col nome di un file. Quando il nome ricavato è un
punto di ingresso generico (`index`, `main`, `cli`) SHALL valere la prima
cartella sopra che non sia impacchettamento (`dist`, `build`, `lib`, `bin`,
`src`, `node_modules`): il nome del pacchetto, non `index`. Due famiglie che differiscono
SOLO per la maiuscola SHALL essere distinte nella frase — il 16/09 la macchina
viva diceva «Claude 6,8 GB» (l'app) accanto a «claude 1,1 GB» (la CLI che l'app
contiene, in esecuzione fuori) — e il nome nudo resta all'app.

Un processo di Topics SHALL essere riconosciuto per sottoalbero del server, per
percorso nostro (il checkout, le worktree degli agenti) e per BUNDLE nostro, che
sono DUE: `Topics.app`, il guscio, e `Topics Host.app`, il programma del
LaunchAgent `com.armonia.topics-server` costruito da questo repo
(`scripts/build-topics-host.sh`). Il secondo è il PADRE di `start-prod.sh` e
quindi un ANTENATO del server, mentre la chiusura dei processi nostri scende dai
figli e non risale: lasciato fuori è una famiglia ALTRUI che porta il nostro
nome, e con sé si tira ogni servizio XPC di cui macOS lo fa responsabile —
misurati il 16/09, 28 processi che non sono nostri per niente. Sotto 0,5 GB una
famiglia NON SHALL essere nominata (nessuno chiude un'app per riavere 400 MB su
una macchina il cui pavimento è 6 GB) e una lettura più vecchia di 3 minuti NON
SHALL essere mostrata, perché nominerebbe un'app già chiusa. Le misure hanno UNA
cifra decimale, la frase è una sola fabbrica per il log e per la card, e la chiave
dell'attesa resta la prima parola («Memoria»): i nomi non SHALL far riscrivere il
chip.

Lo swap SHALL dirsi sostenuto ANCHE quando le pagine rilette dal disco sono
almeno 200 al secondo e il debito NON sta calando. La prima regola si chiude
proprio nel caso peggiore: il 16/09 alle 14:41, con la board ferma, il Mac
rileggeva 956 pagine al secondo con carico 92,7, swap 15,5 GB su 16 e compressore
a 15,1 GB, e il debito cresceva di 0,4 GB al minuto, un decimo sotto il cancello.
Le pagine da sole NON SHALL bastare: sulle 953 righe `[memsig]` del 15-16/09 ci
sono cinque recuperi sopra le 200 al secondo con il debito fermo o in calo, il
più veloce 718,5/s a -0,4 GB al minuto, e frenare lì vorrebbe dire frenare una
macchina che si sta svuotando.

**UN CANCELLO PER NOME, non solo per numero.** Il semaforo dei check
(`scripts/gate-slot.ts`) SHALL ammettere UNA sola corsa per NOME di check su
tutta la macchina, oltre al conteggio degli slot: tre worktree che consegnano
insieme facevano partire tre `eslint` (1,3 GB in due, misurato), e serializzare
due corse dello stesso cancello non costa lavoro in più.

L'attesa per il PROPRIO nome SHALL essere più lunga di quella per uno slot
(30 minuti, `TOPICS_GATE_NAME_MAX_WAIT_MS`: con i 10 dello slot resta sotto i 50 che `update_task` aspetta i check) e restare un limite: dieci minuti
erano meno di una suite unit intera su una macchina carica, e il 14/09/2026 alle
01:08 due `test:unit:shards` da 11 GB l'uno giravano insieme perché il secondo
aveva finito la sua attesa ed era partito «accanto». Mentre un cancello aspetta
se stesso il suo orologio NON SHALL correre: `slot.ts` stampa la riga di attesa
e i check pre-review fermano la scadenza fino alla riga di slot acquisito.
Il cancello per nome SHALL valere anche per i check della board, che girano con
`CI=1`: il runner passa il numero di slot esplicito (KANBAN-15), e senza
strozzatura `slot.ts` NON SHALL stampare la riga di slot acquisito, che su una
card si leggeva come «0 s in coda» di un semaforo mai partito.

**L'INTERFACCIA parla in core a disposizione, una volta sola.** Nelle
impostazioni restano a vista: quanti agenti lavorano con l'anello accanto, la
manopola «N% del libero», e UNA riga «Topics usa X dei Y core a disposizione»
col verdetto. Il verdetto SHALL essere quello del cancello (`admission` sulla
lettura della capacità: stesso campione, stesso costo misurato, stessa isteresi,
e dice quale asse trattiene), mai ricalcolato nel client; senza `admission` non
si disegna. Il verdetto SHALL seguire l'ordine del tick: un riavvio in arrivo e
il PAVIMENTO (`dispatchResourceBlock`) vengono prima del budget, in ENTRAMBE le
modalità, e in «per numero» sono gli unici verdetti che la lettura porta (la
notte del 14/09/2026 il pavimento dei 6 GB era l'unico freno che teneva, e il
pannello diceva in verde «un agent nuovo partirebbe»). Il verdetto SHALL nominare
l'asse CON i due numeri che quell'asse ha confrontato: la CPU col costo di un
agent (o, quando l'agent starebbe sotto il tetto, la linea sotto cui l'USO deve
scendere perché riparta: l'80% dell'usabile meno il costo di un agent, perché il
cancello confronta uso più costo con quell'80%), la
memoria con «servono X GB, liberi per Topics Y GB» quando non ci sta nella quota
del libero e con «Topics tiene X GB su un tetto di Y GB» quando è l'impronta a
superare il tetto, il pavimento con la sua prima frase. Lo stesso vale per la
riga scritta sulla card: le due clausole della memoria hanno due frasi, perché
quella della quota stampata quando scatta l'impronta si contraddice da sola. I
numeri della riga viva SHALL essere quelli del cancello (misura più i turni
ammessi negli ultimi 90 secondi, detti come «N appena partiti»), non la sonda
nuda. Spiegazione, tetto a macchina ferma, portata per macchina e check
congelati stanno sotto «Come funziona», chiuso. L'anello della colonna si
riempie con `uso / usabile`, e un usabile misurato a zero è pieno e oltre, non
un tetto assente. Il popover dice la quota, agenti e core in una riga, la
memoria che il cancello ha confrontato, i check congelati quando ce ne sono e la
spesa. Il chip «Fermane N» risponde a una domanda sul NUMERO e in «per risorse»
NON SHALL comparire. Il motivo scritto sulla card in coda usa le stesse parole.

**Le impostazioni della board stanno in UN dropdown**, ancorato al ⚙ della
toolbar e coerente con gli altri dropdown dell'app (stessa primitiva `Menu`:
flip/clamp, Escape, esclusività fra popover). Resta valido KANBAN-12: una sola
porta alle impostazioni, e nessuna riga sotto la toolbar.

MISURA: `shared/machine-budget.test.ts` per il controllore puro (budget contro
libero, ammissione uno per tick con isteresi, ordine di congelamento, due
letture per decidere, e il rigioco delle otto card del 07/09);
`server/services/budget-governor.test.ts` per il congelamento vero;
`server/services/task-dispatcher-pressure.test.ts` per i due versi dentro il
dispatcher; `server/services/task-dispatcher-admission.test.ts` per le porte
(rigioco della notte del 14/09, rampa fra board e riprese, un giro di reconcile
alla volta, esenzione con check in volo, finestra di memoria sul pavimento e sul
budget); `server/services/mem-signal.test.ts` per la finestra e il verdetto di swap;
`server/lib/card-memory-peaks.test.ts` per il prezzo per card dal picco dei
check; `tests/unit/gate-slot-one-per-name.test.ts` per il cancello per nome;
`bun run probe:budget` come banco sintetico su processi veri (bruciatore, `ps
-o stat` che dice `T`); e2e sul dropdown e sull'anello.

#### Scenario: sopra il budget il secondo agente aspetta
- **GIVEN** la modalità «a budget» al 50% su 12 core (6 core-unità)
- **AND** un agente già in volo mentre Topics tiene 5,8 core-unità
- **WHEN** il dispatcher fa il suo giro
- **THEN** nessun dispatch nuovo parte
- **AND** le card in coda portano il motivo `resource_pressure` con i core usati su quelli a disposizione, la quota e il costo di un agente, e il tono dice che riparte da sola

#### Scenario: non si riparte dove ci si è fermati
- **GIVEN** la coda trattenuta dal budget
- **WHEN** l'uso scende sotto il budget ma resta sopra l'80% di esso
- **THEN** non parte ancora niente: si riprende solo sotto la linea di rientro

#### Scenario: a coda vuota il primo parte comunque
- **GIVEN** la stessa macchina carica e ZERO agenti vivi
- **WHEN** il dispatcher fa il suo giro
- **THEN** un agente parte, e il verdetto dichiara l'esenzione invece di sostenere che la macchina è libera
- **AND** con una corsa di check pre-review in volo non parte, perché la macchina ha già lavoro nostro

#### Scenario: la notte del 14/09 non riparte
- **GIVEN** la modalità «a budget» all'80%, 24 GB liberi, 20 card in Todo e un giro ogni 10 secondi
- **AND** agenti che per 160 s costano un decimo di core e poi 2 core e 2 GB
- **THEN** nei primi 5 minuti partono al massimo 5 agenti

#### Scenario: la rampa è del dispatcher, non della board
- **GIVEN** tre board con card in Todo, oppure un riavvio con sei turni tagliati
- **WHEN** il dispatcher fa il suo giro
- **THEN** parte UNA card, le altre aspettano col chip `queued` e partono una per giro
- **AND** un giro fermo sulla sonda del commit di consegna mentre un'altra board fa partire la sua non ne fa partire una seconda
- **AND** la riga del log del riavvio dice «1 da capo» e «5 in attesa di un posto»

#### Scenario: una lettura sola non riapre il pavimento
- **GIVEN** la modalità «per risorse», tre card in coda e dieci minuti di letture a 5,8 GB
- **WHEN** arriva una lettura a 14,5 GB e poi di nuovo 5,5 (oppure 5,5, 10,4, 5,5)
- **THEN** non parte niente, e la card legge la lettura più bassa degli ultimi 2 minuti

#### Scenario: al boot la finestra è vuota
- **GIVEN** un server appena partito, tre card in coda e letture a 12 GB ogni 10 s
- **THEN** non parte niente prima di 120 s, e la card dice da quanti secondi misura
- **AND** la prima card parte appena la finestra è piena

#### Scenario: un turno in volo non affama la coda
- **GIVEN** la modalità «per risorse», un turno in volo da 10 minuti senza check e il prezzo di una card a 4 GB
- **WHEN** la memoria scende a 5,5 GB e poi resta fra 10,2 e 11,7
- **THEN** una card parte fra 120 e 130 s dopo l'ultima lettura a 5,5
- **AND** con letture fra 9,5 e 11,7 non ne parte nessuna

#### Scenario: un'apertura della finestra ammette al massimo quanto regge il budget
- **GIVEN** la modalità «per risorse», nessun turno in volo, tre card e una finestra fra 10,4 e 11,7 dopo un morso
- **THEN** partono esattamente due card, la terza la trattiene l'asse del budget, e nessun nuovo episodio di memoria si scrive dopo la prima

#### Scenario: per numero il pavimento tiene il turno in volo
- **GIVEN** la modalità «per numero», un turno locale in volo da 5 minuti e 11 GB per 130 s
- **THEN** la seconda card aspetta, e la frase dice i 4,0 GB tenuti per l'agente al lavoro

#### Scenario: l'asse del budget legge la finestra
- **GIVEN** la modalità «per risorse», due turni in volo e letture che alternano 10,5 e 14 GB
- **THEN** la terza card non parte in 5 minuti

#### Scenario: quello che prendono gli altri stringe il budget
- **GIVEN** un budget dell'80% su 12 core e altri processi che ne tengono 10
- **THEN** l'usabile SHALL essere l'80% dei 2 core rimasti, 1,6 core-unità, non 9,6, e la riga sulla card SHALL dire perché

#### Scenario: sopra il budget si congela un check, e riparte da solo
- **GIVEN** due check runner vivi e l'uso sopra il budget per due letture
- **THEN** UNO solo viene congelato, il più recente, e la sua card lo dice
- **AND** quando l'uso torna sotto il 70% del budget per due letture il check viene scongelato, con l'orologio del suo timeout fermo per tutta la pausa

#### Scenario: la memoria sotto il pavimento non congela niente
- **GIVEN** la CPU a riposo (0,4 core-unità su ~3,5) e 2 GB di memoria libera, sotto il pavimento di 6 GB
- **THEN** in 1080 letture NON SHALL essere congelato nessun check
- **AND** due check congelati per la CPU SHALL scongelarsi appena la CPU scende, con la memoria ancora sotto il pavimento

#### Scenario: il verdetto del pannello è quello del cancello
- **GIVEN** la modalità «a budget», Topics a 3,4 core-unità su 3,8 a disposizione e un agente che ne costa 0,5
- **WHEN** si apre il pannello
- **THEN** la riga dice «i nuovi aspettano: CPU», perché è ciò che il cancello risponde (3,4 + 0,5 > 3,8), e non «partirebbe» come direbbe `uso < usabile`
- **AND** con la memoria a trattenere dice «i nuovi aspettano: memoria» con i GB che servono e quelli liberi per Topics, oppure con quanti ne tiene Topics contro il suo tetto

#### Scenario: il pavimento tiene la coda e il pannello lo dice
- **GIVEN** 5,5 GB disponibili sotto il pavimento nativo di 6 GB, con la CPU dentro il budget
- **WHEN** si apre il pannello, in «a budget» o in «per numero»
- **THEN** il verdetto è `floor` e dice la prima frase del pavimento, e l'anello della colonna è pieno con la parola «fermo: niente spazio»
- **AND** il chip «Fermane N» non compare in «a budget»

#### Scenario: un resume trattenuto non riscrive la card a ogni lettura
- **GIVEN** sette card In corso trattenute dal pavimento del runtime nativo, con letture di memoria che attraversano i 6,0 GB (5,7, 5,9, 6,0, 5,8, 6,1) e quindi frasi che passano da «sotto il pavimento» a «in risalita»
- **WHEN** ritentano ogni 6 secondi per due minuti
- **THEN** ogni card riceve al massimo due `task:updated` (l'attesa e il rinfresco dopo un minuto) e resta `queued` con il motivo `resource_floor`
- **AND** un cambio di tipo (pavimento, spesa delle 24 ore) o di risorsa (Memoria, Disco) arriva al ritentativo successivo, mentre il passaggio fra le frasi dello stesso episodio di memoria arriva col rinfresco

#### Scenario: la misura non presa non blocca niente
- **GIVEN** una macchina dove la sonda non risponde
- **THEN** il budget SHALL restare intero: «non lo so» non è «zero», e un governor che non misura non congela niente

#### Scenario: «per numero» non cambia comportamento
- **GIVEN** la modalità di default
- **THEN** il tetto resta quello di prima e nessun budget entra nella decisione

#### Scenario: una manopola fuori scala si stringe, non si rifiuta
- **GIVEN** un valore scritto fuori dai limiti (10%-95%), o illeggibile
- **THEN** vale il limite (o il default 60%), e la percentuale mostrata è quella applicata

#### Scenario: Il server Rust nomina chi tiene la memoria, lettura dopo lettura
- **GIVEN** il server Rust acceso
- **WHEN** il dispatcher chiede chi tiene la memoria fuori da Topics
- **THEN** la lettura parte senza attese e il suo risultato viene tenuto
- **AND** una lettura che si rompe non impedisce le successive


### Requirement: KANBAN-76 — Una card scelta per un nodo gira LÀ, e torna qui come una card locale

Una card il cui `machine_id` nomina un nodo accoppiato SHALL essere ESEGUITA su
quel nodo e NON su questa macchina. Il dispatch locale SHALL saltare worktree,
discorso e turno, e SHALL invece creare sul nodo un task ordinario (`POST
/api/nodes/runs`) con un commento di servizio che nomina la board di origine.

La scelta del nodo SHALL essere UMANA: `machine_id` assente vuol dire «qui», non
esiste un nodo `auto` e nessuna regola SHALL spostare una card su un nodo perché
lì c'è meno carico.

Sul nodo la card SHALL essere un task LOCALE come tutti gli altri: stesso
dispatcher, stesso worktree, stesso tetto e stesso cancello di KANBAN-16. È il
tetto del NODO a decidere quando parte. Su questa board lo slot remoto NON SHALL
consumare posti: con una card remota in `working`, `busyCount()` e il `running`
di `GET /api/system/dispatch-capacity` SHALL restare a zero.

I cancelli che misurano QUESTA macchina NON SHALL trattenere una card remota (nodo
o Cloud Claude): il pavimento di memoria, il budget per risorse e la sua rampa,
l'attesa del task pesante, la sessione esterna su una board in-place e il tetto
locale valgono solo per le card che girano qui. Una card remota in `working` NON
SHALL contare nel censimento locale (`liveAgents`, `busyCount`) né come task
pesante in volo, nemmeno mentre il nodo non ha ancora risposto. Il disco pieno
(la consegna si pianta in questo checkout), il freno di spesa e la finestra del
piano SHALL invece valere anche per lei. Remota vuol dire una macchina CON un
indirizzo: una riga di `machines` senza `base_url` (un vecchio hostname di questo
Mac) resta locale per ogni cancello.

A ogni giro di riconciliazione lo stato e i commenti di servizio del nodo SHALL
essere SPECCHIATI sulla card locale, senza duplicati: la deduplica SHALL passare
dall'ancora di KANBAN-72, cioè dall'id del commento sul nodo. La chat del nodo
NON SHALL essere trasmessa qui.

Quando la card del nodo arriva in `review` il RAMO SHALL arrivare con lei: un
git bundle sul canale già autenticato, verificato (`git bundle verify`) e
piantato in questo checkout come `refs/heads/<branch>`; `delivery_branch` e
`delivery_commit` SHALL essere registrati, e da lì in poi l'atterraggio SHALL
essere quello locale di sempre, invariato. Non SHALL esserci nessun `push` verso
`origin` e nessun remoto condiviso.

Il bundle SHALL presupporre che questo checkout ABBIA il `baseSha`: se non ce
l'ha, SHALL partire UN solo `git fetch --no-tags origin` (mai un prompt), perché
il nodo forca dall'`origin/main` che ha appena scaricato e questo clone può
essere solo indietro. Se il commit manca ancora, il motivo SHALL essere scritto
sulla card e NON SHALL esserci un ripiego a bundle di storia intera. Se il nodo non conosce il repository per la sua origine
git, la risposta SHALL essere un `no_such_repo` dichiarato e NESSUN progetto
SHALL essere creato sul nodo.

Un nodo IRRAGGIUNGIBILE al momento del dispatch SHALL far ASPETTARE la card con
un motivo dichiarato (`node_unreachable`) e un `dispatch_deferred_until`: la card
NON SHALL mai partire su questa macchina perché il nodo non ha risposto.

MISURA: `bun test server/services/task-dispatcher-remote-node.test.ts
server/services/task-dispatcher-remote-local-gates.test.ts
tests/integration/nodes-routes.test.ts server/services/node-client.test.ts` verde,
e `npx playwright test tests/e2e/board-remote-node.spec.ts` verde: la corsia
remota non spende il tetto locale, il giro del bundle pianta il ramo su un repo
git vero, e il chip del nodo sopravvive al reload.

#### Scenario: la card parte sul nodo, non qui
- **GIVEN** una card in `todo` con `machine_id` di un nodo accoppiato
- **WHEN** il dispatcher la prende
- **THEN** nessun worktree e nessun discorso locale SHALL nascere
- **AND** sul nodo SHALL esistere un task in `todo` con un commento che nomina l'origine

#### Scenario: la corsia remota non spende il tetto locale
- **GIVEN** una card remota in lavorazione
- **THEN** `busyCount()` SHALL essere 0
- **AND** il `running` della capacità di dispatch SHALL essere 0

#### Scenario: il ramo torna come bundle
- **GIVEN** la card del nodo passata in `review` con un commit sul suo ramo
- **WHEN** questa board riconcilia
- **THEN** `refs/heads/<branch>` SHALL esistere in questo checkout
- **AND** `delivery_branch` e `delivery_commit` SHALL essere registrati

#### Scenario: CI già verde sul commit consegnato
- **GIVEN** una consegna di nodo il cui commit ha la CI di GitHub verde e i posti di misura tutti occupati
- **THEN** la card SHALL entrare in `review` senza chiedere un posto
- **AND** una CI verde su un altro commit SHALL NOT valere

#### Scenario: il verde vuole anche i test Rust
- **GIVEN** un commit consegnato con `ci.yml` verde e una run «Rust server»
- **THEN** il verde SHALL valere solo se anche quella è conclusa bene
- **AND** annullata SHALL essere rilanciata una volta e attesa come in corso (senza rilancio possibile nessun esito), rossa SHALL essere rossa coi suoi job, in corso SHALL essere in corso
- **AND** anche le righe `github-ci:*` SHALL leggere la run «Rust server» del commit
- **AND** un commit senza run «Rust server» SHALL restare giudicato da `ci.yml`

#### Scenario: CI rossa per colpa della card
- **GIVEN** una consegna di nodo il cui commit ha la CI rossa, non ereditata da main
- **THEN** la card SHALL tornare all'agente col nome del controllo, contando nei rimandi

#### Scenario: un rosso della macchina non è della card
- **GIVEN** una CI rossa solo per un runner perso, un passo di preparazione o un limite di tempo
- **THEN** la card SHALL NOT tornare all'agente
- **AND** un passo rimasto senza conclusione SHALL contare come runner perso
- **AND** il rosso SHALL essere giudicato con `classifyEjection`, come fanno la coda di unione e il riconciliatore

#### Scenario: le letture di GitHub non crescono col numero di consegne in attesa
- **GIVEN** più consegne che aspettano la CI
- **THEN** ogni consegna SHALL rileggerla ogni 3 minuti
- **AND** una lista sola delle ultime corse SHALL rispondere a tutte quelle che ci stanno dentro
- **AND** una lettura fallita SHALL NOT interrompere l'attesa di una CI vista in corso

#### Scenario: l'attesa prima della review ha un tetto
- **GIVEN** una consegna che aspetta la CI o un posto di misura
- **THEN** il tetto SHALL essere scritto sulla riga della card e SHALL NOT ripartire al riavvio
- **AND** allo scadere la card SHALL andare in `review` col motivo, dopo aver riletto la CI

#### Scenario: il repository che il nodo non ha
- **GIVEN** una origine git che nessun progetto del nodo conosce
- **THEN** la risposta SHALL essere `no_such_repo`
- **AND** nessun progetto SHALL essere creato sul nodo

#### Scenario: nodo muto, nessun ripiego locale
- **GIVEN** un nodo che non risponde al momento del dispatch
- **THEN** la card SHALL restare in coda col motivo `node_unreachable`
- **AND** nessun turno SHALL partire su questa macchina

#### Scenario: GitHub rifiuta il push della sessione cloud
- **GIVEN** una sessione cloud il cui `git push` riceve un 403 da GitHub e non arriva nessun ramo
- **THEN** la card SHALL andare in review con `cloud_push_denied`, nominando l'account
- **AND** un 403 citato solo nel riassunto finale SHALL NOT bloccare l'account

#### Scenario: la card chiede immagini e la consegna cloud non ne porta
- **GIVEN** una card il cui testo o la cui barra chiede una prova per immagini, e una consegna cloud senza nessuna immagine
- **THEN** la card SHALL NOT entrare in review, e la sessione SHALL ricevere il motivo in un secondo giro
- **AND** al secondo giro senza immagini la card SHALL lasciare il cloud, o fermarsi col motivo se nessuna macchina può fare le foto

#### Scenario: le immagini della sessione cloud tornano col ramo
- **GIVEN** immagini committate sotto `.topics-proof/` sul ramo di consegna e tolte nel commit successivo
- **THEN** la board SHALL leggerle dalla storia del ramo e allegarle al thread della card
- **AND** lo scatto del ponte Mac SHALL NOT bastare per un confronto, un prima/dopo, due larghezze o una pagina che esiste solo su un ramo

### Requirement: KANBAN-77 — Un nodo è vivo finché i suoi POLL rispondono, non finché l'orologio dice di sì

La vitalità di una corsa remota SHALL essere contata in POLL FALLITI
CONSECUTIVI, mai in tempo trascorso. Il portatile chiuso non produce nessun
poll: una regola a tempo seppellirebbe ogni card remota al risveglio, che è
esattamente la morte auto-inflitta contro cui `sweepDeadTurns` tiene la sua
isteresi. Venti minuti SENZA nessun poll SHALL seppellire ZERO corse; `K = 30`
poll consecutivi FALLITI SHALL seppellirne esattamente una.

Una corsa sepolta SHALL rimettere la card in `todo` con il tentativo RIMBORSATO,
come gli orfani di KANBAN-10, e SHALL lasciare UNA sola nota di sistema, non una
per giro.

Una corsa sepolta NON SHALL essere una corsa MORTA sul nodo: potrebbe stare
ancora lavorando. Perciò una nuova corsa per la stessa card SHALL prima
CANCELLARE la vecchia sul nodo (`DELETE /api/nodes/runs/<id>`), e ogni rapporto
che porta l'id di una corsa sepolta SHALL essere IGNORATO. Senza queste due cose
la card raccoglie due consegne e due rami.

MISURA: `bun test server/services/task-dispatcher-remote-node.test.ts` verde: 20
minuti senza poll non seppelliscono nulla, 30 poll falliti seppelliscono UNA
volta con una nota sola, il rapporto tardivo di una corsa sepolta è scartato, e
la corsa nuova è preceduta dalla cancellazione della vecchia.

#### Scenario: una sessione cloud che lavora senza commentare
- **GIVEN** una corsa sul cloud che continua a mandare eventi ma non scrive commenti da oltre tre ore
- **WHEN** la board la legge
- **THEN** il rapporto porta l'ora dell'ultimo evento come segno di vita e la corsa non è chiusa per stallo

#### Scenario: la macchina che dorme
- **GIVEN** una corsa remota e venti minuti senza NESSUN poll
- **THEN** nessuna corsa SHALL essere sepolta

#### Scenario: trenta poll falliti
- **GIVEN** una corsa remota
- **WHEN** 30 poll consecutivi falliscono
- **THEN** la corsa SHALL essere sepolta UNA volta
- **AND** la card SHALL tornare in `todo` col tentativo rimborsato
- **AND** SHALL esserci UNA sola nota di sistema

#### Scenario: un poll riuscito azzera il conto
- **GIVEN** 29 poll falliti consecutivi
- **WHEN** il poll successivo riesce
- **THEN** il conto SHALL tornare a zero e nulla SHALL essere sepolto

#### Scenario: il rapporto tardivo di una corsa sepolta
- **GIVEN** una corsa sepolta e una corsa nuova per la stessa card
- **WHEN** arriva un rapporto che porta l'id della corsa sepolta
- **THEN** SHALL essere ignorato

#### Scenario: la corsa vecchia si cancella prima di crearne una nuova
- **GIVEN** una card rimessa in coda dopo una sepoltura
- **WHEN** il dispatcher la riprende per lo stesso nodo
- **THEN** `DELETE /api/nodes/runs/<vecchia>` SHALL precedere la creazione

#### Scenario: le copie di una card chiusa che la card non nomina più
- **GIVEN** una card che ha lasciato una corsa su un nodo e poi ha cambiato macchina, o il cui nodo era muto quando la corsa andava cancellata
- **WHEN** la card è chiusa o archiviata, e il server chiede a ogni nodo quali corse tiene ancora aperte (`GET /api/nodes/runs`, ogni dieci minuti)
- **THEN** la corsa SHALL essere cancellata su quel nodo, e la sua cartella torna a chi pulisce
- **AND** SHALL restare quella di una card ancora aperta, e quella di una card che questa board non conosce

### Requirement: KANBAN-137 — Un riavvio del server non butta via né la corsa né la consegna di un nodo

Dopo un riavvio, una card su un nodo SHALL tornare in coda soltanto se il nodo RISPONDE che la sua corsa non c'è più o è chiusa. Un nodo che non risponde (nessuna strada, nessuna risposta in tempo) SHALL lasciare la corsa alla card: il riattacco si ritenta ai giri successivi, e la coda arriva solo dopo `NODE_REATTACH_PATIENCE_MS` di silenzio. Una consegna già arrivata e piantata qui, la cui misura prima della review era in corso, SHALL essere ripresa dalla riga della card (prima il trasporto, cioè il ramo su origin e la sua PR, poi la misura, poi review o ritorno all'agente sul rosso) senza nessuna corsa nuova sul nodo. La ripresa SHALL rileggere tutto dalla riga della card, così che un secondo riavvio durante la ripresa la riprenda di nuovo invece di lasciarla ferma. Il tetto di tempo della misura prima della review SHALL partire quando la misura ottiene il suo slot nel meter, mai mentre la card aspetta in coda: con più consegne riprese insieme di quante il meter ne misuri alla volta, quelle in coda SHALL essere misurate anche se aspettano lo slot più a lungo del tetto.

La corsa SHALL restare aperta finché ramo e commit di QUESTA corsa non sono registrati sulla card: un riavvio nel trasporto o nell'impianto SHALL riagganciarla e registrare il ramo nuovo, mai concludere la consegna della corsa precedente. Il nodo cloud SHALL tenere leggibile una sessione finita finché la board non la cancella. Una card senza ramo né commit registrati, con lavoro su rami precedenti, SHALL NOT entrare in review dalla ripresa; l'approvazione SHALL rispondere 409 quando un ramo successivo a quello rimandato ha lavoro fuori da `main`.

#### Scenario: Il nodo è irraggiungibile al boot e poi torna
- **GIVEN** una card con una corsa aperta su un nodo e un riavvio del server
- **WHEN** al boot il nodo non risponde, e al giro dopo risponde che la corsa è in corso
- **THEN** la corsa si riaggancia, senza cancel né nuova corsa, e la card resta `in_progress`

#### Scenario: Riavvio durante la misura di una consegna già piantata
- **GIVEN** una consegna del nodo piantata qui e la sua misura prima della review in corso
- **WHEN** il server riparte
- **THEN** il ramo va su origin con la sua PR, la misura riprende sulla consegna piantata, e la card va in review senza nessuna corsa nuova

#### Scenario: Un secondo riavvio durante la ripresa
- **GIVEN** una consegna del nodo piantata qui, ripresa al boot
- **WHEN** il server riparte di nuovo durante il push o durante la misura
- **THEN** al boot dopo la ripresa ricomincia dalla riga della card, la PR resta una sola e la card va in review senza nessuna corsa nuova

#### Scenario: Più consegne riprese insieme di quanti slot ha il meter
- **GIVEN** quattro consegne del nodo piantate qui, riprese allo stesso boot, e il meter che ne misura tre alla volta
- **WHEN** la quarta aspetta lo slot più a lungo del tetto della misura
- **THEN** la quarta viene misurata comunque e va in review con il ramo su origin e la sua PR, senza nessuna corsa nuova

#### Scenario: Riavvio prima che la consegna sia scritta sulla card
- **GIVEN** una card con la consegna di una corsa precedente registrata (o con ramo e commit vuoti), senza `prior_commit`, e un nodo che riporta un ramo nuovo
- **WHEN** il server riparte prima che il ramo nuovo sia registrato
- **THEN** la corsa si riaggancia e la card va in review con ramo e commit nuovi

#### Scenario: Una card uscita dalla review per aspettare riparte e il server si riavvia
- **GIVEN** una card in review con la sua consegna, che si mette in attesa e poi riparte
- **WHEN** il server si riavvia prima che la corsa nuova esista
- **THEN** la card torna in coda e non in review: uscendo dalla review la consegna è diventata quella del giro prima

#### Scenario: Corsa chiusa senza niente di registrato
- **GIVEN** una card con la corsa chiusa, ramo e commit vuoti e un ramo precedente
- **WHEN** il server riparte
- **THEN** la card non entra in review, e un commento nomina i rami su cui guardare

### Requirement: KANBAN-78 — Ciò che Topics lancia per un agente non passa mai davanti a chi usa la macchina

Tutto ciò che Topics avvia PER CONTO DI UN AGENTE SHALL girare a priorità bassa:
`nice` 15 su ogni unix e, su macOS, la classe QoS `utility`, che lo scheduler legge
prima ancora del nice. Vale per i check di consegna (`review_checks`), per i comandi
che il runtime nativo esegue per un agente e per il PTY di un agente — sotto-agente
con un padre, card in un worktree sotto `~/.topics/worktrees/`, subagent sotto
`.claude/worktrees/` — dal momento in cui nasce, così che tutto ciò che quel PTY
genera erediti la priorità. I terminali della persona nel repo restano a priorità
normale: sono quelli che qualcuno sta aspettando.

Il tetto «per risorse» decide se un agente NUOVO può partire; non può far scansare
quelli che già girano. Il 06/09/2026 alle 14:00, con cinque card e i loro check
(cinque `tsc`, un `eslint`, quattro shard unit, una build Vite e un Chromium per
consegna), la macchina segnava carico 47 su dodici core e WindowServer al 73 %: la
flotta e il desktop erano alla stessa priorità. Con questa regola la flotta rallenta
quando la persona scrive, e non il contrario.

Ogni demozione SHALL essere best-effort: un binario mancante non ferma il lavoro che
doveva rallentare.

Su Windows, che ha le classi di priorità al posto di `nice`, i processi di un agente
(CLI, comandi del runtime nativo e, su un nodo, il Chromium dei suoi strumenti) SHALL
scendere sotto il normale appena nati, così che i figli nascano lì. Il servizio di un
nodo appaiato (`TOPICS_NODE_SERVICE=1`) SHALL portarsi sopra il normale, e l'attività
pianificata che lo avvia SHALL girare a priorità normale: il segnale di vita del nodo
non deve aspettare dietro al lavoro pesante (28/12: un PC al 100% di CPU per prove
browser dato per offline, e due agenti persi).

#### Scenario: un nodo Windows carico resta raggiungibile
- **GIVEN** il server di un nodo Windows avviato con `TOPICS_NODE_SERVICE=1`
- **THEN** il suo processo è sopra il normale e la CLI di una card sotto il normale
- **AND** un server avviato da quel nodo per conto di un agente non si alza a sua volta

#### Scenario: un check di consegna nasce a priorità bassa
- **GIVEN** un check di `review_checks` che parte in un worktree
- **THEN** il suo argv è preceduto da `nice -n 15` (e da `taskpolicy -c utility` su macOS), e i suoi figli lo ereditano

#### Scenario: il PTY di un agente è demotato, quello della persona no
- **GIVEN** un PTY creato per un sotto-agente, o con cwd sotto `~/.topics/worktrees/` o `.claude/worktrees/`
- **THEN** il suo pid viene demotato appena il bridge lo consegna
- **GIVEN** un PTY aperto dalla persona nel repo
- **THEN** la sua priorità non cambia

#### Scenario: la CLI di una card è demotata, quella di una chat della persona no
- **GIVEN** la CLI (`claude`, `codex`) che il provider spawna per una sessione legata a una card dispatchata, o con cwd in un worktree di agente
- **THEN** il suo pid viene demotato appena lo spawn lo consegna (anche quando è il broker ai-bridge a spawnarla), così che i test, le build e i Chromium che la card lancia ereditino la priorità
- **GIVEN** la CLI di una chat della persona nel suo repo
- **THEN** la sua priorità non cambia

### Requirement: KANBAN-79 — Il carico del dispatcher si legge SEMPRE, non solo quando è già un problema

L'header della colonna «In progress» SHALL mostrare, accanto al conteggio, un
indicatore del carico del dispatcher: un anello che si riempie con
`agenti in volo / tetto effettivo` e UNA parola che dice come sta andando
(«leggero», «pieno», «oltre il limite», «senza limite»). Niente core, niente
percentuali e nessuna azione: l'avviso con l'azione «ferma N» resta il chip del
carico nella toolbar, che questo indicatore non duplica.

Perché esiste: prima la board parlava del carico solo sopra la raccomandazione, e
a riposo taceva. Chi si chiedeva «perché la card in Todo non parte?» non aveva
niente a schermo che rispondesse, pur essendoci già il dato (la sonda dei 15
secondi dello store del tetto globale).

**Una lettura sola, tre superfici.** L'indicatore, il suo popover e il pannello
delle impostazioni SHALL derivare tutti da `dispatchLoadReading` sullo stesso
store: due copie della stessa lettura sono due superfici libere di divergere,
che è il guasto già visto sul tetto.

**Ciò che non si sa non si disegna.** Con il tetto in `auto` e la sonda ancora
muta il limite è ignoto: l'anello resta vuoto e la parola lo dice, invece di
mostrare pieno o vuoto come se fosse una misura. Senza tetto l'anello è vuoto e
la parola è «senza limite»: un riempimento contro l'infinito non significa
niente.

**Il freno «per risorse» si riempie sull'usabile.** In quella modalità il
numero non si applica (KANBAN-75): l'anello si riempie con `uso / core a
disposizione` e la parola nomina il freno. Sopra il tetto la lettura NON si
scrive come frazione: «4 di 2» si legge come un avanzamento su un totale.

**Quando il cancello trattiene, l'anello lo dice.** Se `admission` risponde no,
in qualunque modalità, l'anello SHALL essere pieno e la parola SHALL nominare
l'asse («aspetta: CPU», «aspetta: memoria», «fermo: niente spazio», «fermo:
riavvio») invece del freno: un anello al 61% con «a budget» mentre la memoria
tiene la coda, o «3 di 4» mentre il pavimento non ammette nessuno, si leggono
come posto libero.

**I numeri esistono, a un clic, e ognuno una volta.** Il popover SHALL dire la
modalità del tetto (a budget: la quota del libero), la derivazione del limite
effettivo (`12 core → 4`, e SOLO quando è la macchina ad averlo derivato), gli
agenti in volo (a budget: nella stessa riga dei core a disposizione), i check
congelati quando ce ne sono, la spesa delle ultime 24 ore e la porta alle
impostazioni. A budget dice anche la memoria che il cancello ha confrontato
(quanti GB tiene Topics, quanti ne restano liberi per Topics, quanti ne chiede un
agent) e, quando il cancello trattiene, il verdetto con i suoi numeri. Il load
della macchina e la memoria libera grezza non ci sono: descrivevano le app di chi
sta al computer e non decidevano niente.

MISURA: `client/src/components/Board/dispatchLoad.test.ts` per la lettura pura
(sotto, al, oltre il tetto; sonda muta; tetto spento; numero fisso);
`client/src/components/Board/DispatchLoadGauge.test.tsx` per i tre stati
disegnati e il pannello senza secondo indicatore; ed e2e
`tests/e2e/board-dispatch-load-gauge.spec.ts` per il popover, i due freni, il
tetto di spesa, la geometria e la larghezza del telefono.

#### Scenario: sotto il tetto l'anello è parziale e la parola è neutra
- **GIVEN** la sonda risponde 2 agenti in volo su un tetto di 4
- **THEN** l'header di «In progress» mostra l'anello riempito a metà e la parola «leggero»

#### Scenario: oltre il tetto cambia la tinta, non il riempimento
- **GIVEN** la sonda risponde 5 agenti in volo su un tetto di 4
- **THEN** l'anello è pieno, la tinta è quella di allarme e la parola è «oltre il limite»

#### Scenario: i numeri sono nel popover
- **GIVEN** l'indicatore nell'header, con il tetto in automatico su una macchina da 12 core
- **WHEN** ci si clicca sopra
- **THEN** si apre un popover che dice «12 core → 4» e porta alle impostazioni

#### Scenario: la memoria trattiene e l'anello non mostra posto
- **GIVEN** il freno a budget, la CPU di Topics al 61% dell'usabile e `admission` che trattiene sulla memoria
- **THEN** l'anello è pieno, la parola è «aspetta: memoria» e il popover dice i GB che il cancello ha confrontato

### Requirement: KANBAN-80 — Il modello di dispatch salvato resta visibile anche col suo provider giù

La tendina del modello di dispatch nel pannello impostazioni della board SHALL
mostrare sempre il valore salvato (`dispatchModel`), anche quando il suo
provider non compare più nel catalogo dei modelli disponibili (`models`). Il
componente `Select` che disegna la tendina cade sul proprio placeholder `-`
quando il valore scelto non è tra le opzioni: se l'opzione mancante viene
semplicemente omessa, l'utente legge «non impostato» mentre `dispatch_model`
nel database resta quel valore, e il dispatcher (`task-dispatcher.ts`) ci gira
sopra comunque. È uno stato silenzioso e ingannevole — l'utente vede una cosa,
l'agente ne fa un'altra — ed è esattamente la riconciliazione che
`TaskModelMenuOptions` è stato scritto per non fare, per il cassetto e il
composer.

**Costruzione delle opzioni.** L'elenco dei modelli, con il valore salvato
aggiunto se mancante, SHALL essere costruito da una funzione pura
(`taskModelCatalog`, `client/src/hooks/useTaskModelCatalog.ts`), non inline nel
JSX: il caso «provider giù» non è raggiungibile da un test che monta il
pannello intero, ma è provabile in tre righe contro l'helper.

MISURA: `client/src/components/Board/TaskModelMenuOptions.test.tsx` — valore
presente nel catalogo (nessun doppione), valore presente ma il provider è
sparito (compare comunque, selezionato, con l'etichetta amichevole), nessun
valore salvato (nessuna voce in più).

#### Scenario: il provider del modello salvato è scollegato
- **GIVEN** `dispatchModel` è `claude-sonnet-5` e `models` non lo contiene più
- **THEN** la tendina mostra comunque `claude-sonnet-5` (etichettato «Sonnet 5»), selezionato

#### Scenario: nessun modello salvato
- **GIVEN** `dispatchModel` è `null`
- **THEN** la tendina mostra solo «Auto», nessuna voce in più

### Requirement: KANBAN-81 — La finestra della checklist tiene lo step che ha qualcosa da dire, non quello che capita per primo

La card mostra al massimo cinque step, il resto dietro «+N… Vedi tutti». Quali
cinque SHALL dipendere da ciò che lo step dice, non dalla sua posizione: uno
step che porta `subtaskWork` — «nessuno la lavora», «nel turno del padre» —
SHALL tenere il suo posto nella finestra, e uno che non ha niente da dire
SHALL cederlo.

PERCHÉ: una checklist si lavora dall'alto, quindi i primi cinque sono quelli
già fatti, sbarrati. Con una finestra posizionale (`slice(0, 5)`) l'unico step
ancora aperto finisce oltre la piega — cioè sparisce esattamente la riga per
cui il chip è stato scritto. E la card è l'UNICO posto in cui un sottotask si
vede sulla board: le colonne portano solo le radici.

MISURATO il 12/09/2026 su una board viva, card `e1cdd61d`: sei step, cinque fatti,
e il sesto — `8951cc50`, in In Progress dal 09/09 senza `dispatch_state`, senza
agente e con zero tentativi, con `subtaskWork: unattended` già calcolato dal
server — era il `+1` dietro la piega. Due giorni di una card che sembrava in
lavorazione, con la frase che diceva il contrario già pronta a un clic di
distanza.

**L'ordine non cambia.** La checklist è una sequenza: riordinarla per far
salire una riga scambierebbe una lettura sbagliata con un'altra. Si sceglie
QUALI righe entrano, si rendono nell'ordine loro.

MISURA: `client/src/components/Board/checklistWindow.test.ts` (la scelta) e
`tests/e2e/board-checklist-window.spec.ts` (la card vera).

#### Scenario: cinque step fatti e uno che nessuno lavora
- **GIVEN** una card con sei step, i primi cinque `done` e il sesto `in_progress` con `subtaskWork: unattended`
- **THEN** la card mostra quel sesto step, col chip «nessuno la lavora»
- **AND** la piega dice «+1»

#### Scenario: nessuno step parla
- **GIVEN** una card con sette step e nessun `subtaskWork`
- **THEN** la card mostra i primi cinque, e la piega dice «+2»

### Requirement: KANBAN-82 — La finestra di memoria sopravvive a un ricarico breve

Il minimo su 2 minuti nasce da una lista di campioni che vive nel processo. Con
`TOPICS_SERVER_WATCH=1` il server riparte a ogni salvataggio in `server/`, e per
120 secondi `heldMemory()` non ha una risposta: ogni ammissione e ogni `resume`
sono bloccati, a macchina libera come a macchina piena. Misurate 28 finestre
azzerate in 25,7 ore su 44 riavvii, circa 56 minuti al giorno di coda ferma che
non dipende dalla memoria.

I campioni del segnale di memoria SHALL sopravvivere al riavvio del processo, e
al boot SHALL essere ricaricati applicando lo STESSO taglio che vale fra due
campioni vivi (`MEM_SAMPLE_GAP_MS`, 30 s): un processo tornato su in pochi
secondi eredita una finestra valida, uno fermo dieci minuti riparte da zero come
oggi. La regola «non parto su una lettura sola» NON cambia.

#### Scenario: un riavvio di tre secondi non azzera la finestra
- **GIVEN** tredici campioni buoni scritti fino a tre secondi fa
- **WHEN** il processo riparte e chiede il minimo su 2 minuti
- **THEN** la risposta NON SHALL essere «la sto misurando», e il minimo SHALL essere quello dei campioni ereditati

#### Scenario: una pausa lunga riparte da zero
- **GIVEN** campioni vecchi di dieci minuti
- **WHEN** il processo riparte e chiede il minimo su 2 minuti
- **THEN** la risposta SHALL essere «la sto misurando»

### Requirement: KANBAN-91 — Due blocchi diversi non condividono la chiave di dedup

La chiave che evita di riscrivere la stessa attesa e' la prima parola del motivo.
«Memoria: la sto misurando da 11 s su 120» e «Memoria quasi finita: la lettura
piu' bassa degli ultimi 2 minuti e' 4,8 GB» hanno la stessa prima parola, quindi
la seconda non viene MAI scritta: e' uno stato di 120 secondi garantito a ogni
boot che zittisce per sempre il motivo vero. Misurati 80 commenti su 80 dopo il
15/09 17:49 con la frase di riscaldamento e zero con quella vera, mentre la
colonna `dispatch_error` accanto veniva rinfrescata ogni 60 secondi col testo
giusto: chip e conversazione dicevano due cose diverse.

Il riscaldamento della finestra SHALL essere un blocco a se' ai fini della
chiave, oppure NON SHALL essere scritto affatto sulla conversazione della card,
visto che dura 120 secondi e il chip lo dice gia'. Quando il motivo CAMBIA, la
card SHALL riceverlo: un registro «gia' detto» SHALL decadere al cambio della
frase, non solo alla fine del blocco.

#### Scenario: il motivo vero arriva sulla card
- **GIVEN** una card trattenuta al boot, con la finestra ancora vuota
- **WHEN** la finestra si riempie e il blocco diventa quello del pavimento
- **THEN** la conversazione della card SHALL portare il motivo del pavimento

### Requirement: KANBAN-92 — Gli orologi che reclamano una card non guardano cio' che il dispatcher riscrive

Tre backstop esistono per reclamare una card che nessuno sta lavorando, e tutti e
tre oggi non scattano.

`taskIdleDays` prende il massimo fra `tasks.updated_at`, l'ultimo commento e
l'ultimo messaggio. Ma `setDispatchState` riscrive `updated_at` ogni 60 secondi
proprio mentre trattiene la card, quindi l'inattivita' e' sempre circa zero e
`decideWorktreeReap` risponde `keep` per sempre: misurato su 7 card su 7, e zero
abbandoni in tutta la storia del log. L'inattivita' di un task SHALL essere
misurata solo su segni che il LAVORO lascia — commenti d'agente, messaggi del
topic, tentativi, mtime del transcript — mai su una colonna che il dispatcher
riscrive mentre aspetta.

**E nemmeno su un commento che ha scritto una macchina.** `MAX(created_at) FROM
task_comments` (`worktree-gc-runner.ts`) non filtra autore ne' `kind`, quindi
ogni nota di servizio (`author = 'system'`) azzera l'orologio esattamente come
farebbe una parola d'agente. Non e' teorico: le note che KANBAN-86 e KANBAN-87
aggiungono nascono proprio sulle card che nessuno sta piu' lavorando — una
consegna che ha smesso di ripartire, una coda ferma dietro il muro di un
provider — cioe' le uniche che l'abbandono dovrebbe raggiungere. Il segno di vita
SHALL essere una parola di un agente o di una persona; una riga scritta dal
server NON SHALL contare.

Il tetto sulla DURATA di una serie di attese (`WAIT_SERIES_MAX_MS`, 4 ore) e'
letto in un solo punto, dentro `deferForWait`, cioe' solo se un altro turno parte
e ridichiara l'attesa. Se il dispatcher non ammette piu' nessuno la serie cresce e
nessuno la guarda: misurate 2 card oltre il tetto da 45 e 31 ore, zero parcheggi
`waited_out`, zero notifiche. Il tetto SHALL essere valutato anche da fuori, in un
giro che passa comunque card per card, e oltre il tetto la card SHALL essere
parcheggiata come farebbe `deferForWait`.

Quel giudice di fuori NON SHALL scavalcare la sveglia che l'agente ha chiesto.
`deferForWait` accetta fino a 1440 minuti e la produzione li usa — fra le 78 note
«riprovo tra ~N min» ci sono 240, 180 e 120 — quindi una singola attesa piu' lunga
di quattro ore e' una card normale, non una card ferma. Finche'
`dispatch_deferred_until` e' nel futuro nessun turno ha potuto guardare se la
condizione e' arrivata, e li' il giudice SHALL tacere. Il tetto sulla DURATA resta
un tetto su una SERIE: con una sola attesa dichiarata l'orologio SHALL partire
dalla sveglia, non dalla dichiarazione, perche' il tempo in cui nessuno ha guardato
la card comincia li'.

Il tetto sul CONTEGGIO dipende da chi rimanda. Un'attesa dichiarata dall'agente
(`wait_for_condition`) costa un turno intero alla ripartenza, che rilegge card,
thread e repo per trovare la condizione ancora assente: alla SECONDA attesa di
fila per la stessa ragione la card SHALL fermarsi in `backlog` con `waited_out` e
il fronte `task:parked` SHALL chiedere all'umano (`AGENT_WAIT_STREAK_CAP` = 1).
Un'attesa della macchina (il nodo che non risponde) non apre nessun turno e SHALL
tenere il tetto largo (`WAIT_STREAK_CAP` = 6).

E il tetto SHALL valere solo su una serie ANCORA IN CORSO. Un turno che e'
ripartito dopo la dichiarazione e ha smesso di aspettare chiude la serie, e
nessuna rimessa in coda del dispatcher azzera `wait_since` — solo umano→todo,
review e done — quindi la colonna sopravvive proprio al turno che ha smesso.
Misurato contro `origin/main` sulla forma che il DB vivo porta (`c4d48d3e`:
`wait_streak` 1, `wait_since` di cinque ore fa, `dispatch_deferred_until` NULL):
main la manda `in_progress` con un turno partito, il giudice di fuori la
parcheggiava `backlog` / `waited_out` con zero turni, cioe' il contrario di cio'
che questo requisito serve a fare. Il segno SHALL essere la finestra di rinvio:
`deferForWait` la scrive a ogni dichiarazione e il claim la azzera, quindi su una
riga che porta ancora `wait_since` una finestra NULL dice esattamente «un turno e'
gia' ripartito e non ha ridichiarato l'attesa». NON SHALL essere l'istante
dell'ultimo turno (`task_attempts.created_at`, `in_progress_at`) confrontato con
`wait_since`: su una serie di due o piu' attese quell'istante e' SEMPRE successivo
a `wait_since` — e' cio' che una serie e' — quindi quel confronto spegnerebbe il
backstop invece di delimitarlo.

Una card che un umano ha bocciato riparte oggi con «il tuo turno e' stato
interrotto, continua il lavoro rimasto»: il testo del rifiuto viveva in una Map in
memoria e muore al primo riavvio, mentre `tasks.reopened_actor` dice sulla riga
chi ha riaperto. Misurate 3 card bocciate il 15/09, ferme da 45 ore, ognuna
passata per 44 riavvii. Quando `reopened_actor` e' `human` e la riapertura e'
successiva alla fine dell'ultimo turno, il messaggio di ripresa SHALL essere
composto con i commenti umani da quella riapertura in poi, mai col sollecito da
turno interrotto.

#### Scenario: una card trattenuta invecchia davvero
- **GIVEN** una card il cui ultimo commento d'agente ha nove giorni e il cui chip e' stato riscritto un minuto fa
- **WHEN** il giro delle worktree la valuta
- **THEN** l'inattivita' SHALL essere di nove giorni

#### Scenario: una nota del server non e' un segno di vita
- **GIVEN** la stessa card, con una nota di servizio scritta dal server un minuto fa
- **WHEN** il giro delle worktree la valuta
- **THEN** l'inattivita' SHALL restare di nove giorni

#### Scenario: la serie di attese sfonda il tetto senza un turno nuovo
- **GIVEN** una card con `wait_since` a cinque ore fa e nessun turno partito da allora
- **WHEN** il giro periodico la valuta
- **THEN** la card SHALL essere parcheggiata con lo stato `waited_out`

#### Scenario: un'attesa sola e lunga non e' una serie sfondata
- **GIVEN** una card che ha dichiarato UNA attesa di 480 minuti, quattro ore fa
- **WHEN** il giro periodico la valuta
- **THEN** la card NON SHALL essere parcheggiata, perche' la sveglia che ha chiesto e' ancora davanti

#### Scenario: un turno gia' ripartito chiude la serie, e la card parte
- **GIVEN** una card con `wait_streak` 1, `wait_since` a cinque ore fa e `dispatch_deferred_until` NULL perche' un turno l'ha gia' reclamata
- **WHEN** il giro la valuta
- **THEN** la card NON SHALL essere parcheggiata, e il giro successivo del dispatcher SHALL farla partire

#### Scenario: un turno che RIDICHIARA l'attesa lascia la serie in corso
- **GIVEN** la stessa card, il cui turno ha dichiarato di nuovo la stessa attesa
- **WHEN** la serie supera le quattro ore e la sveglia e' passata
- **THEN** la card SHALL essere parcheggiata con lo stato `waited_out`

#### Scenario: al secondo rimando dell'agente la card chiede
- **GIVEN** una card il cui agente ha gia' dichiarato un'attesa per «la CI sta girando»
- **WHEN** il turno successivo dichiara di nuovo la stessa attesa
- **THEN** la card SHALL essere parcheggiata con lo stato `waited_out`, senza finestra di rinvio, e nessun terzo turno SHALL partire

#### Scenario: il nodo muto non consuma il tetto dell'agente
- **GIVEN** una card assegnata a un nodo che non risponde per la seconda volta
- **WHEN** il dispatcher la rimanda
- **THEN** la card SHALL restare in `todo` con `node_unreachable`

#### Scenario: una bocciatura umana riparte col suo testo
- **GIVEN** una card con `reopened_actor = 'human'` e tre obiezioni scritte dall'umano
- **WHEN** il server riparte e la riadotta
- **THEN** il messaggio di ripresa SHALL contenere le obiezioni, e NON SHALL essere il sollecito da turno interrotto

### Requirement: KANBAN-93 — Un verdetto letto dalla CI finisce sempre in qualcosa su cui si puo' agire

Le righe `unit-ci` ed `e2e-ci` leggono la CI della pull request invece di girare
sul Mac. Il verdetto NON MISURATO e' l'esito giusto quando la prova non c'e', ma
oggi e' anche un vicolo cieco: nessuno dei suoi rami dice che cosa farebbe
uscire la card da li'. Misurato: 15 delle ultime 100 sha con una run
`pull_request` di `ci.yml` hanno come ULTIMA run una `cancelled`, cioe' sono gia'
adesso nello stato terminale che non produce mai un verdetto.

Quando l'ultima run di uno sha e' TERMINALE e senza verdetto (cancellata,
superata, oppure completata senza il job o senza il passo che la riga legge),
riconsegnare lo STESSO commit non puo' funzionare: il push esce zero perche' il
ramo e' gia' aggiornato, la bozza viene riusata, e la lettura ritrova la stessa
run morta. Il giro SHALL provare UNA volta a far ripartire quella run, e se non
puo' SHALL dire nel referto che serve un commit nuovo, invece di descrivere solo
cio' che non ha misurato.

Il giro di attesa SHALL fermarsi al primo ROSSO gia' accertato, marcando le altre
righe CI come non misurate con quella ragione: la regola «ci si ferma al primo
rosso» vale gia' per i comandi locali, e aspettare l'altra riga fino alla scadenza
di 60 minuti consegna in ritardo un rosso che era azionabile subito.

La sonda che riconosce una pull request in conflitto SHALL essere considerata
consumata solo su una risposta CONCLUSIVA: una risposta indeterminata o una
lettura fallita NON SHALL disarmarla, altrimenti l'unico modo che il giro ha di
riconoscere il conflitto si brucia al primo tentativo e restano 55 minuti di
attesa muta.

Un ramo senza commit propri oltre `main` NON SHALL produrre due righe verdi: non
c'e' niente da misurare, e il verde di una riga che non ha misurato niente e' la
bugia che queste righe esistono per non dire. SHALL essere NON MISURATO con quella
ragione.

NON MISURATO su quel ramo rimanda la consegna all'agente invece di farla entrare
in review, e questo e' voluto. Pesato il 17/09/2026, quando tre card vere di
quella notte avevano esattamente questa forma (lavoro gia' dentro `main`, niente
da landare): da qui dentro quella forma e' indistinguibile da un commit fatto sul
ramo sbagliato, da una worktree riportata su `main` o da un ramo che un rebase ha
svuotato, e due verdi sull'unico ingresso in cui NON si e' misurato niente sono
la bugia che queste righe esistono per non dire. Sbagliata era la ragione: «serve
un commit nuovo» e' l'unica uscita che un agente puo' prendere, e per una card
gia' dentro main quel commit non esiste. La ragione SHALL nominare ENTRAMBE le
uscite, quella di una persona per prima.

Il contratto che fissa i nomi letti nella CI SHALL coprire anche la FORMA dei nomi
dei job e2e, non solo il nome del passo unit: oggi un secondo asse nella matrice
rinominerebbe i job e ogni consegna tornerebbe NON MISURATA con la CI verde, senza
che nessun cancello se ne accorga.

Durante l'attesa della CI — quindici minuti misurati su una run normale — la card
SHALL portare il link della pull request e quello della run appena esistono, e la
riga di attesa NON SHALL attribuire la misura al cancello della board mentre a
misurare e' GitHub.

Un verdetto NON MISURATO SHALL essere dipinto come non misurato ovunque compaia:
il chip della card lo distingue gia', il dettaglio della card lo dipinge rosso, e
due verdetti opposti sulla stessa card sono peggio di nessuno dei due.

#### Scenario: una run terminale senza verdetto non gira a vuoto
- **GIVEN** uno sha la cui ultima run `pull_request` e' completata e cancellata
- **WHEN** il giro di attesa la legge
- **THEN** SHALL provare una volta a farla ripartire, e se non puo' il referto SHALL dire che serve un commit nuovo

#### Scenario: il primo rosso chiude il giro
- **GIVEN** la riga unit gia' rossa e la riga e2e ancora in corso
- **WHEN** il giro valuta se continuare
- **THEN** SHALL uscire subito, e la riga e2e SHALL risultare non misurata con la ragione del rosso

#### Scenario: una risposta indeterminata non consuma la sonda del conflitto
- **GIVEN** nessuna run dopo la soglia di grazia e una lettura della mergeability che non conclude
- **WHEN** il giro riprova al ciclo successivo
- **THEN** la sonda SHALL essere ancora armata

#### Scenario: nessun commit proprio non e' un verde
- **GIVEN** una consegna il cui sha non ha commit propri oltre `main`
- **WHEN** le righe CI vengono valutate
- **THEN** SHALL essere non misurate, e il referto SHALL nominare sia l'uscita della persona (lavoro gia' in `main`, card da chiudere) sia quella dell'agente (un commit nuovo)

### Requirement: KANBAN-86 — Una card non dice «verde» su un commit la cui CI e' rossa

Le due righe CI leggono una FETTA della prova: `unit-ci` il passo «Unit +
integration tests» del job `check`, `e2e-ci` i quattro shard. E' la lettura
giusta per quello che devono misurare, ma produce una frase piu' larga di cio'
che sa: la card scrive «i check pre-review sono verdi» mentre la run della sua
stessa pull request e' rossa per un passo che nessuna delle sei righe guarda.

Osservato il 17/09/2026 su due delle tre consegne con lavoro vero arrivate in
review quella notte. Su `topics/clumsy-wren` (run 35168540957) e
`topics/imperial-canal` (run 35169547221) il job `check` e' fallito allo step
«Bundle size budget» — `entry_eager.gz` di 314 e 28 byte oltre il tetto — mentre
lo step «Unit + integration tests» era `success` e i quattro shard e2e verdi.
Risultato: `checks_state = 'pass'`, chip verde, e la run della PR
`completed/failure`.

Prima del PATCH questa prova non esisteva affatto e la card non poteva
contraddirla. Adesso esiste, e' a due chiamate di distanza, ed e' rossa: guardarne
una fetta e chiamarla verde e' peggio che non averla, perche' la card AFFERMA
qualcosa che la CI smentisce.

Quando la run che le righe CI hanno letto e' rossa, il giro NON SHALL chiudere
con tutte le righe verdi. SHALL aggiungere al referto il fatto, nominando il job
e il passo che hanno fallito e il link alla run, e il verdetto complessivo della
card NON SHALL essere `pass`. Le singole righe restano quello che sono — il passo
unit era verde e dirlo e' corretto — ma la CARD non puo' dichiararsi verde su una
CI rossa.

«ROSSA» SHALL essere letto dai JOB, non solo dalla conclusione della run. La
chiusura tutta-verde non aspetta la run: scatta appena l'ultima riga dichiarata
ha un verdetto, e li' `run.conclusion` puo' essere ancora `null`. Sonda del
17/09/2026 contro la guardia che leggeva solo la run: run `in_progress` con un
job ancora vivo, `check` GIA' `completed/failure` al passo «Bundle size budget»,
passo unit verde e quattro shard verdi davano `rows.ok = [true, true]` e
`ciRunRed = [null, null]`, cioe' la card verde che KANBAN-86 vieta. La variante
piu' probabile e' la stessa chiusura con tutti i job finiti e la run non ancora
girata a `completed` fra la chiamata `runs()` e la `jobs()` dello stesso poll:
sulle 33 run di `ci.yml` misurate quel giorno l'ultimo job e' sempre uno shard
e2e e `check` finisce da 2,8 a 10,7 minuti prima, quindi oggi quella finestra e'
di secondi e si allarga appena `check`, o `tauri` con la cache Rust fredda,
superano gli shard. Quando invece la run E' conclusa, la sua conclusione SHALL
prevalere: GitHub la calcola su tutti i job.

Questo NON SHALL diventare un sesto cancello che rifa' in locale cio' che la CI
misura: la lettura e' la stessa gia' fatta, un campo dello stesso oggetto.

#### Scenario: la run e' rossa altrove
- **GIVEN** un commit la cui run ha il passo unit verde, gli shard e2e verdi e il job `check` fallito a un passo successivo
- **WHEN** il giro chiude
- **THEN** il verdetto della card NON SHALL essere `pass`, e il referto SHALL nominare il job e il passo falliti con il link alla run

#### Scenario: il job e' gia' rosso e la run non e' ancora conclusa
- **GIVEN** lo stesso commit, con la run ancora `in_progress`, un job che le righe CI non leggono gia' fallito e gli altri ancora vivi
- **WHEN** il giro chiude perche' tutte le righe dichiarate hanno un verdetto verde
- **THEN** il verdetto della card NON SHALL essere `pass`, e il referto SHALL nominare il job e il passo gia' falliti

### Requirement: KANBAN-89 — La spia «check in corso» la accende il registro vivo, non la riga

Una corsa di check vive nel processo (`checks-gate.ts`). La riga dice
`checks_state = 'running'` per tutta la sua durata, e a spegnerla c'era un solo
chiamante: la costruzione della rotta, cioe' l'unico istante in cui il registro
del cancello e' vuoto per costruzione e ogni spia nel database e' quindi di un
processo morto.

Un boot non e' mai stato l'unico modo di lasciarne una accesa. Se `measure()`
finisce senza scrivere lo stato terminale — il freno dello swap,
`throwIfStopping()`, una qualunque eccezione che il cancello registra come
`corsa … esplosa` — il cancello lascia la chiave e la riga continua a dire
«running». Misurato il 17/09/2026: 89 boot hanno trovato almeno una spia gia'
accesa (71 volte 1, 16 volte 2, una volta 4, una volta 6). Fra due boot quella
riga mentiva a tutti i suoi lettori: 1253 riarmi del giudice di stallo, e una
passata StaleStream che rispondeva `extend` a ogni turno muto di quella sessione,
quindi un turno morto non veniva mai finalizzato.

Il predicato che dice «questa sessione aspetta i NOSTRI check» SHALL leggere il
registro vivo del cancello, e la riga SHALL essere una conferma, non una fonte.

Una passata periodica SHALL riconciliare le due, tenendo in mano il registro
vivo: spegne le spie che il cancello non conosce piu', e NON SHALL toccare una
corsa viva ne' una in coda dietro la corsa di un'altra card. Finche' la rotta non
esiste — nessun registro da incrociare — la passata NON SHALL spegnere niente:
li' ogni spia e' ancora affare della passata del boot.

Spegnere la spia non basta: la card resta ferma senza giro, perche' in-processo
solo un `ChecksInterruptedError` con motivo `swap` fa ripartire la consegna, e il
boot ormai ci rinuncia dopo tre giri (KANBAN-87). Per ogni spia spenta la passata
SHALL riemettere la consegna che questo processo sta ancora tenendo per quella
card, se ne tiene una, e SHALL annunciare la card alle board che ce l'hanno
aperta.

#### Scenario: una riga «running» senza corsa viva non trattiene nessun orologio
- **GIVEN** una card `in_progress` con `checks_state = 'running'` e il cancello che non conosce piu' quella corsa
- **WHEN** il giudice di stallo chiede se la sessione aspetta i nostri check
- **THEN** la risposta SHALL essere no

#### Scenario: la passata spegne l'orfana e lascia stare la viva
- **GIVEN** due card con la spia accesa, di cui una con la corsa ancora nel registro
- **WHEN** la passata periodica gira
- **THEN** SHALL spegnere solo quella che il registro non conosce, annunciarla, e riemetterne la consegna

#### Scenario: prima che la rotta esista non si spegne niente
- **GIVEN** una spia accesa e nessun registro del cancello ancora disponibile
- **WHEN** la passata periodica gira
- **THEN** NON SHALL spegnere niente

### Requirement: KANBAN-87 — Lo stesso giro di consegna non riparte all'infinito, e i giri si contano per consegna

Riemettere una consegna al boot vale solo finche' il giro che avvia puo' arrivare
a un verdetto. Con `TOPICS_SERVER_WATCH=1` un SIGTERM arriva a ogni salvataggio
sotto `server/` — 6 riavvii nell'ora 14/09T23, 4 nell'ora T20, 1-2 all'ora per
tutto il 16/09 — mentre un giro con le righe CI costa minuti di comandi locali
piu' fino a 65 minuti di attesa della CI. Senza un conteggio lo stesso giro
ripartiva da zero a ogni boot, senza misurare niente e senza dirlo.

I giri di una consegna SHALL essere contati sulla riga che la ricorda, e oltre un
tetto il boot NON SHALL rifare il giro: SHALL scriverlo sulla card, una volta, e
dimenticare la riga. Nient'altro SHALL essere toccato — la card resta
`in_progress`, il ramo e il commit dove l'agente li ha lasciati — perche' a
sbloccarla e' una persona o una consegna nuova.

IL CONTO E' DELLA CONSEGNA, NON DELLA CARD. Una consegna su un commit DIVERSO
SHALL ripartire da zero: l'agente che ha committato una correzione sta facendo
lavoro nuovo, ed ereditare i giri bruciati lo zittirebbe prima del suo primo
giro. Un commit memorizzato NULL vuol dire «non l'abbiamo mai saputo», non
«stessa consegna» — ed e' proprio il caso che brucia i giri piu' facilmente,
perche' la gamba interrotta scrive la riga prima che il checkout sia risolto.

La tabella SHALL degradare come se il conteggio non esistesse quando la colonna
non c'e' (un database ripristinato da un backup precedente alla migration): la
riga SHALL essere scritta lo stesso, e il conteggio SHALL rispondere zero.
Perdere la riga costa un riallineamento, perdere la scrittura costa la consegna.

#### Scenario: oltre il tetto la card riceve una riga invece di un giro muto
- **GIVEN** una consegna il cui giro e' stato tagliato dal riavvio tre volte
- **WHEN** il boot successivo la riprende
- **THEN** NON SHALL partire nessun comando, la riga SHALL essere dimenticata, e la card SHALL dire che serve un commit nuovo o una persona

#### Scenario: una consegna su un commit nuovo non eredita i giri bruciati
- **GIVEN** una riga che ha bruciato tre giri senza mai conoscere il suo commit
- **WHEN** arriva una consegna con un commit
- **THEN** il conto SHALL tornare a zero

#### Scenario: senza la colonna dei giri la consegna si ricorda lo stesso
- **GIVEN** un database senza la colonna del conteggio
- **WHEN** una consegna viene ricordata
- **THEN** la riga SHALL esserci, e il conteggio SHALL rispondere zero

### Requirement: KANBAN-88 — Un muro di giorni si dichiara come tale, e lo dice UNA volta per card

L'etichetta di un hold del provider era la sola ora locale, e un'ora sola non
distingue sei ore da sei giorni. Misurato il 17/09/2026: `provider-hold.json`
portava un muro Codex scritto il 13/09 alle 17:39 e in scadenza il 19/09 alle
14:45, mentre il log ripeteva «resumes at 14:45» 43 volte fra il 13/09T15:38 e il
16/09T22:28 — e la board manda ogni card a quel provider.

L'etichetta SHALL portare anche la data quando l'attesa non finisce oggi. Oltre
un giorno l'attesa NON SHALL essere raccontata come il reset di una finestra: e'
un piano esaurito, e a muovere le card e' una persona che cambia il modello della
board o l'account. La card SHALL riceverlo nel suo thread, non solo nel chip.

UNA VOLTA PER CARD, E ATTRAVERSO I RIAVVII. Un registro «gia' detto» che vive nel
processo non e' una difesa qui: il processo riparte ogni ~35 minuti (44 riavvii
in 25,7 ore) mentre l'attesa dura giorni, e la finestra di dedup dei commenti e'
di 10 secondi. Con 7 card in coda dietro un muro di 6 giorni fanno circa 300
paragrafi identici al giorno, cioe' la stessa pila che KANBAN-91 esiste per
chiudere. E la frase CAMBIA da sola — conta i giorni che restano — quindi la
difesa sul testo identico non basta: la nota SHALL occupare uno slot nel thread,
e quella nuova SHALL sostituire la vecchia invece di aggiungersi.

#### Scenario: cinque boot su tre giorni lasciano un paragrafo, non cinque
- **GIVEN** una card in coda dietro un muro di sei giorni
- **WHEN** il server riparte cinque volte, due a 35 minuti e due a un giorno di distanza
- **THEN** il thread SHALL portare una sola nota, e SHALL essere quella corrente

#### Scenario: un muro di ore resta un'attesa
- **GIVEN** un hold che finisce fra un'ora
- **WHEN** il dispatcher valuta la card
- **THEN** il chip SHALL dire l'ora del reset, e il thread NON SHALL ricevere niente

### Requirement: KANBAN-90 — Un numero che frena il lavoro si configura e dice su quale carico è tarato

**Il pavimento memoria dei check SHALL comparire nella sezione globale del
pannello impostazioni della board**, accanto al tetto degli agenti e alla fetta
di macchina, perche' e' dello stesso tipo: vale per tutto il server, non per la
board da cui il pannello e' aperto. SHALL essere un campo numerico in GB con
`min` 0 e `max` 16, e SHALL salvarsi come si salvano gia' gli altri due — PATCH
sulla rotta globale, adozione ottimistica con lo stesso clamp del server,
broadcast agli altri client aperti.

**SHALL dire accanto a quale carico copre, non solo il numero.** Un pavimento
nudo e' la cosa che ha prodotto i 6 GB: una cifra senza provenienza che nessuno
osa toccare. La riga di aiuto SHALL nominare il comando di check piu' caro
misurato e il suo costo, cosi' che chi alza o abbassa il numero veda subito
contro cosa lo sta mettendo.

**`0` SHALL essere leggibile come «spento», non come «zero gigabyte».** Un campo
numerico che a zero cambia natura deve dirlo: il testo accanto SHALL cambiare, e
non SHALL servire aprire il codice per sapere che cosa fa quel valore.

#### Scenario: il pavimento si cambia dalla sezione globale e arriva agli altri client
- **GIVEN** il pannello impostazioni di una board aperto, con il pavimento a 3 GB
- **WHEN** scrivo 4 nel campo «Memoria libera richiesta (GB)» della sezione globale
- **THEN** parte un PATCH sulla rotta globale con `checksMemFloorGB: 4`
- **AND** il campo mostra 4 subito, con lo stesso clamp del server (0-16, arrotondato al GB)
- **AND** gli altri client aperti ricevono `board:global-cap` con `checksMemFloorGB: 4`

#### Scenario: la riga di aiuto nomina il check più caro e il suo costo
- **GIVEN** il pavimento acceso a 3 GB
- **WHEN** guardo la riga sotto il campo
- **THEN** la riga nomina il comando di check più caro misurato e il suo costo («lint a freddo: 1,9 GB»)

#### Scenario: 0 si legge «spento»
- **GIVEN** il pannello impostazioni aperto
- **WHEN** il pavimento vale 0
- **THEN** il campo mostra 0 e non una casella vuota
- **AND** la riga sotto dice che il freno è spento, al posto della riga di aiuto

### Requirement: KANBAN-94 — La vista lista è un'alternativa al kanban, non un secondo pannello

**Un tasto accanto alla ricerca SHALL alternare fra vista kanban e vista
lista**, senza aprire menu ne' pagine separate. Lo stato SHALL essere leggibile
da un solo attributo booleano (`aria-pressed`), cosi' che il tasto stesso dica
in quale vista ci si trova, non solo la switchi.

**La scelta SHALL persistere fra sessioni**, salvata in locale sul client: e'
una preferenza di chi guarda la board, non un dato della board stessa, quindi
non SHALL viaggiare sul server ne' propagarsi agli altri client aperti.

**In vista lista le colonne SHALL impilarsi verticali, a tutta riga fino a un
tetto di lettura (48rem, `max-w-3xl`) e centrate**, invece di stare affiancate
come corsie di un carosello — lo scopo e' portare le card piu' in alto nello
schermo, non solo cambiare la direzione dello scroll. Il tetto c'e' perche' una
lista a tutta larghezza su un pannello ultrawide e' stata segnalata come
inutilizzabile, non piu' leggibile (card a551b940).

#### Scenario: il tasto alterna e ricorda
- **GIVEN** la board e' in vista kanban
- **WHEN** la persona preme il tasto accanto alla ricerca
- **THEN** le colonne SHALL impilarsi verticali, e la scelta SHALL sopravvivere a un ricaricamento della pagina

**Una sezione di stato senza card e senza bozza in corso, in vista lista,
SHALL non disegnare niente** — ne' intestazione ne' corpo vuoto. Nella vista a
colonne una colonna vuota resta un bersaglio di drop visibile; in una lista
verticale non ha nulla da offrire e la sua sola presenza spinge in basso le
sezioni piene, il difetto esatto che la vista lista esiste per correggere.

#### Scenario: una sezione vuota non lascia un buco
- **GIVEN** la vista lista e uno stato senza card ne' bozza aperta
- **WHEN** la board renderizza le sue sezioni
- **THEN** quello stato SHALL non comparire, e le sezioni con card SHALL restare adiacenti

### Requirement: DIFFPV-01 — Il pacchetto del diff nomina le due revisioni che confronta

La risposta di `GET /api/boards/:p/tasks/:t/diff` (con e senza `?attempt=`) e di
`GET /api/boards/:p/publish-diff` SHALL portare `revs: { base, head }`:

- `base`: lo SHA intero del Prima, risolto con `git rev-parse` dalla gamma di
  `resolveTaskDiffRange` (`task-diff-range.ts:252`) o dalla gamma della
  pubblicazione (`tasks.ts:3219`). Mai un nome simbolico (`main`, `sha^1`,
  `origin/x`): un nome si sposta, uno SHA no.
- `head`: lo SHA intero del Dopo, oppure `null` quando la gamma e' `live` e il
  Dopo e' l'albero di lavoro del worktree.

Ogni voce di `stat` SHALL portare `origPath` quando `--name-status` dice `R` o
`C` (oggi `gitDiffBundle`, `tasks.ts:620-624`, tiene solo il path nuovo), e
`rowFromDiffStat` (`changedFiles.ts:80`) SHALL passarlo alla riga.

Il campo `base` di oggi (il selettore di `git diff`) resta com'e': nessuno nel
client lo legge.

#### Scenario: card gia' fusa
- **GIVEN** una card fusa su main e il worktree potato (fonte `landed-merge`)
- **WHEN** il client chiede il diff della card
- **THEN** `revs.base` e' lo SHA di `<merge>^1` e `revs.head` e' lo SHA del merge,
  entrambi di 40 caratteri esadecimali

#### Scenario: worktree vivo
- **GIVEN** una card con il worktree vivo e un file non ancora committato
- **WHEN** il client chiede il diff della card
- **THEN** `revs.head` e' `null` e `revs.base` e' lo SHA della base propria della card

#### Scenario: file rinominato
- **GIVEN** una consegna che rinomina `docs/a.png` in `docs/b.png`
- **THEN** la voce di `stat` per `docs/b.png` porta `origPath: "docs/a.png"`

### Requirement: DIFFPV-02 — Un'immagine cambiata si vede, Prima e Dopo

Un file la cui estensione e' un'immagine (`png jpg jpeg gif webp avif bmp ico`,
dalla mappa condivisa `shared/preview-kind.ts`) SHALL mostrare, quando lo si
apre, una coppia Prima/Dopo al posto di `tr('diff.binary')`
(`UnifiedDiff.tsx:219-220`):

- `data-testid="diff-image-pair"`, con dentro `diff-image-before` e
  `diff-image-after`, ognuno un `<img>` il cui `src` e' la rotta dei byte
  (DIFFPV-05) alla revisione giusta, con l'etichetta «Prima»/«Dopo» e le
  dimensioni in pixel lette da `naturalWidth`/`naturalHeight`.
- Affiancate sopra i 640px di larghezza del pannello, una sotto l'altra sotto.
- File aggiunto: solo il Dopo. Cancellato: solo il Prima. Rinominato: il Prima
  legge da `origPath`.
- Niente si scarica finche' il file resta chiuso nel pannello.
- Un `<img>` che non carica SHALL dire «Anteprima non disponibile» al suo posto,
  mai un riquadro vuoto.
- Sul worktree vivo il Dopo SHALL rileggersi quando il pacchetto riletto porta
  per quel file un altro blob (la riga `index` del blocco): l'URL porta quel
  blob (`&v=`), perche' una pagina riusa l'immagine gia' caricata a URL uguale.
- Un binario che non e' un'immagine (PDF, font, archivio) SHALL restare
  «binario» come oggi.

#### Scenario: coppia Prima/Dopo
- **GIVEN** una card la cui consegna modifica `assets/logo.png`
- **WHEN** chi rivede apre quel file nel pannello «Modifiche»
- **THEN** compaiono due `<img>`, con `src` che punta alla rotta dei byte con
  `blob=<revs.base>` e `blob=<revs.head>`
- **AND** il testo «binario» non c'e'

#### Scenario: immagine nuova sul worktree vivo
- **GIVEN** un PNG creato dall'agente e mai committato
- **WHEN** lo si apre
- **THEN** c'e' solo il Dopo, con `blob=worktree`

#### Scenario: gli altri binari
- **GIVEN** una consegna che aggiunge un `.pdf`
- **WHEN** lo si apre
- **THEN** il pannello dice «binario» come oggi, e nessuna richiesta di byte parte

### Requirement: DIFFPV-03 — Markdown e SVG si aprono sul diff, e si possono vedere resi

Un `.md`/`.markdown` o un `.svg` SHALL aprirsi sulle righe del diff, come oggi,
con un interruttore «Diff | Anteprima» nell'intestazione del file.
«Anteprima» SHALL mostrare la versione Dopo (Prima se il file e' cancellato):
il `.md` reso da `MarkdownPreview` (caricato pigro come in `FilePane`), lo
`.svg` come `<img>` dalla rotta dei byte.

Le immagini relative dentro un `.md` reso SHALL leggere dalla rotta dei byte alla
STESSA revisione, con il path risolto dalla cartella del `.md`; un path che esce
dalla radice del repository resta testo alternativo. Oggi `MarkdownPreview` le
risolve sul disco (`client/src/components/MessageContent.tsx:589-602`, con la
cartella da `MarkdownBaseDirContext`, `:43`), che per una consegna non ancora
fusa e' la copia sbagliata del file.

Le note di revisione restano sulla vista diff: tornando da «Anteprima» a «Diff»
una nota in sospeso SHALL essere ancora al suo posto.

Il `.md` reso e' un file consegnato che nessuno ha ancora rivisto:
- l'HTML grezzo SHALL tenere solo gli elementi di un elenco (testo, tabelle,
  immagini, `details`), e perdere ogni altro: quelli che eseguono codice o
  caricano un altro documento (`script`, `iframe`, `object`, `embed`), quelli che
  agiscono sull'intera pagina (`base`, `meta`, `link`, `style`, `form`), e quelli
  a cui nessuno ha pensato. L'app non ha CSP: un `<iframe srcdoc>` eseguirebbe il
  suo script con l'origine dell'app. Vale per ogni `.md` reso, anche aperto dal
  disco in `FilePane` (BROWSER-PERM-01);
- un link con uno schema (`https:`, `mailto:`) SHALL aprirsi come ogni link
  dell'app; uno verso un punto dello stesso file (`#…`, una nota) SHALL portare
  li'; un link relativo SHALL restare testo: nomina un file a quella revisione, e
  seguito porterebbe via la pagina dell'app;
- quello che il file disegna SHALL restare dentro il riquadro dell'anteprima:
  un `style="position:fixed"`, o le classi dell'app (`fixed inset-0`), non
  coprono la finestra e i suoi pulsanti (`contain: paint` sul riquadro).

Sul worktree vivo «Anteprima» SHALL rileggersi quando il pacchetto riletto porta
per quel file un blocco diverso, come «File intero».

#### Scenario: si apre sul diff
- **GIVEN** una consegna che modifica `README.md`
- **WHEN** lo si apre
- **THEN** si vedono le righe `+/-` e l'interruttore e' su «Diff»
- **WHEN** si sceglie «Anteprima»
- **THEN** compare un titolo reso (`h1`/`h2`) del README nella versione Dopo

#### Scenario: immagine del README alla stessa revisione
- **GIVEN** un `README.md` che include `![](docs/shot.png)`, e `docs/shot.png`
  cambiato nella stessa consegna
- **WHEN** si apre «Anteprima»
- **THEN** l'`<img>` reso punta alla rotta dei byte con `file=docs/shot.png` e la
  stessa `blob` del README

#### Scenario: niente iframe, niente navigazione
- **GIVEN** un `README.md` consegnato con un `<iframe srcdoc>` e un link
  `[regole](CONTRIBUTING.md)`
- **WHEN** si apre «Anteprima»
- **THEN** nell'anteprima non c'e' nessun `iframe`, e «regole» e' testo e non un link
- **AND** un `<div style="position:fixed;inset:0">` del README sta dentro il
  riquadro dell'anteprima

### Requirement: DIFFPV-04 — «File intero» sui file di testo

Un file di testo (non binario) SHALL avere l'interruttore «File intero», che
richiede il patch di quel solo file con tutto il file come contesto
(`?file=<path>&context=full`, sulla stessa gamma di `gitDiffFilePatch`,
`tasks.ts:691`) e lo disegna con le stesse righe di oggi.

Le ancore delle note (`path`, `line`, `side`) SHALL restare valide fra le due
viste: i numeri di riga sono quelli del file in entrambe.

Un file rinominato o copiato SHALL chiedere il suo patch anche con il path
vecchio (`&orig=<origPath>`, tenuto alle regole del path): git accoppia una
rinomina solo fra i path che gli si mostrano, e con il solo path nuovo il file
arriva «nuovo», tutto aggiunto e senza lato vecchio.

Il tetto di 600 righe per file SHALL cedere quando oltre il tetto cade una nota
del file o, in «File intero», il primo blocco cambiato: la vista si apre intera.

«File intero» SHALL rileggersi quando il pacchetto riletto nomina altre
revisioni o porta per quel file un blocco diverso (l'agente scrive ancora sul
worktree vivo).

Un file SHALL aprirsi su «File intero» invece che su «Diff» quando una sua nota
in sospeso non ha una riga nel diff: una nota scritta in «File intero» su una
riga fuori dai blocchi cambiati, o qualsiasi nota di un file il cui patch non e'
arrivato. Senza, il pannello riaperto mostra il contatore delle note e nessuna
nota. Una vista scelta a mano vince.

#### Scenario: una nota sopravvive al cambio di vista
- **GIVEN** una nota in sospeso sulla riga 40 del lato nuovo di `server/x.ts`
- **WHEN** si accende «File intero»
- **THEN** la nota compare sotto la riga 40, e le righe fuori dai blocchi
  cambiati compaiono senza colore

#### Scenario: file rinominato e modificato
- **GIVEN** una consegna che rinomina `docs/vecchio.txt` in `docs/nuovo.txt` e
  cambia la riga 9
- **WHEN** si accende «File intero»
- **THEN** la riga 1 compare senza colore e la vecchia riga 9 c'e' come rimossa

#### Scenario: nota fuori dai blocchi cambiati
- **GIVEN** una nota in sospeso sulla riga 1 di `server/y.ts`, il cui unico
  blocco cambiato copre le righe 6-12
- **WHEN** il pannello si riapre
- **THEN** il file si apre su «File intero» e la nota compare sotto la riga 1

#### Scenario: nota oltre il tetto
- **GIVEN** una nota sulla riga 1500 di un file di 2000 righe
- **WHEN** si accende «File intero»
- **THEN** la nota compare sotto la riga 1500 senza cliccare «mostra tutto»

### Requirement: DIFFPV-05 — La rotta dei byte serve solo cio' che il pannello nomina

`?file=<path>&blob=<rev>` sulle rotte `/diff` e `/publish-diff` SHALL:

- accettare come `rev` solo `revs.base`, `revs.head` o `worktree` (e `worktree`
  solo su una gamma `live`) della gamma risolta ADESSO; altrimenti `409`
  `{ code: "stale_rev" }`, e il client rilegge il pacchetto. Cosi' i byte mostrati
  sono sempre quelli dei commit che l'elenco nomina, anche se la card e' stata
  fusa fra l'elenco e il clic.
- tenere `path` alle regole di `gitDiffFilePatch`: relativo, senza `..`, senza
  NUL, letto con `--literal-pathspecs`;
- su `worktree`, leggere dal disco solo se il `realpath` del file sta dentro il
  `realpath` del worktree (`isInsideDir`, `scripts/lib/bundle/path-containment.ts:28`):
  un symlink che esce SHALL essere `404`;
- servire solo le estensioni della mappa condivisa, con il loro MIME; il resto
  `415`;
- oltre 10 MB (`git cat-file -s`, o la dimensione su disco) `413` con
  `{ size }`, senza leggere il file;
- mandare i byte in streaming, mai con `.text()` o un buffer intero;
- mandare `X-Content-Type-Options: nosniff` e, per lo SVG,
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`.

#### Scenario: symlink che esce dal worktree
- **GIVEN** nel worktree vivo `leak.png` e' un symlink a un file fuori dal worktree
- **WHEN** si chiede `?file=leak.png&blob=worktree`
- **THEN** la risposta e' `404` e nessun byte di quel file esce

#### Scenario: path e revisioni fuori dal pacchetto
- **WHEN** si chiede `?file=../x.png`, o un `blob` che non e' `revs.base`/`revs.head`,
  o `?file=.env`
- **THEN** le risposte sono rispettivamente `400`, `409` e `415`

#### Scenario: PNG intatto
- **GIVEN** un PNG consegnato
- **WHEN** si chiede alla rotta con `blob=<revs.head>`
- **THEN** il `Content-Type` e' `image/png` e i byte sono identici a
  `git cat-file blob <revs.head>:<path>`

### Requirement: KANBAN-MOBILE-01 — La barra in alto della board non scorre in verticale

Richiesta dell'utente, 05/10/2026: «mi fa scrollare verticalmente la top bar
della Kanban». La barra della board è chrome fisso: scorre in orizzontale
quando i suoi controlli non ci stanno (KANBAN-47), e NON SHALL mai scorrere in
verticale, su nessuna finestra e con nessun puntatore.

Misurato prima della correzione, sul telefono, in orizzontale e sull'iPad:
`overflow-y` calcolato `auto` (lo impone `overflow-x: auto`) e `scrollHeight`
40 contro `clientHeight` 36, cioè 4 px di corsa verticale, prodotti dall'area da
44 px che `.tap-expand` proietta sotto un dito attorno a un glifo da 24.

#### Scenario: telefono, orizzontale, iPad
- **GIVEN** la board aperta a 390x844, 844x390 e 820x1180 col dito
- **WHEN** si leggono `overflow-y`, `scrollHeight` e `clientHeight` della barra
- **THEN** la barra NON SHALL essere un asse di scorrimento verticale con contenuto che lo eccede

### Requirement: KANBAN-MOBILE-02 — Sul telefono il campo di ricerca della board è un bersaglio da dito ed è la riga

Richiesta dell'utente, 05/10/2026: «la barra di ricerca è troppo piccola nella
Kanban». Sotto un dito il campo di ricerca (e l'`<input>` che riceve il tocco)
SHALL essere alto almeno 44 px, come ogni altro controllo della barra
(KANBAN-12). Sotto la larghezza `sm` la board occupa lo schermo intero e il
campo SHALL prendere almeno tre quarti della larghezza visibile, su una riga sua; il
bottone che apre il resto sta sulla barra del titolo (KANBAN-PHONE-SHEET-01).

Misurato prima: campo 231x24 su una finestra da 390, `<input>` 197x24, il
segnaposto tagliato a «@agente, et».

#### Scenario: telefono
- **GIVEN** la board a 390x844 col dito
- **WHEN** si misurano il campo e il suo `<input>`
- **THEN** entrambi SHALL essere alti almeno 44 px e il campo largo almeno il 75% della finestra

### Requirement: KANBAN-MOBILE-03 — Una colonna riempie l'altezza, e scorre solo quando le card sforano

Richiesta dell'utente, 05/10/2026: «le colonne della Kanban dovrebbero
[riempire] lo spazio, a meno che non ci siano troppe card». Il riquadro di ogni
colonna SHALL essere alto quanto lo spazio della riga, qualunque cosa contenga;
il suo corpo SHALL scorrere solo quando le card eccedono lo spazio visibile.

Misurato prima: vero già sul ramo principale (colonne 744 px su 744 utili a
390x844, Todo con due card senza scorrimento). Il requisito esiste perché la
correzione di KANBAN-MOBILE-04 tocca proprio il corpo della colonna, e un
pavimento di padding sbagliato farebbe scorrere anche una colonna da due card.

#### Scenario: due card contro quattordici
- **GIVEN** una colonna con due card e una con quattordici, a 390x844
- **THEN** entrambe SHALL essere alte quanto la riga (±1 px), la prima NON SHALL scorrere e la seconda sì

### Requirement: KANBAN-MOBILE-04 — In fondo a una colonna l'ultima card ha spazio sotto

Richiesta dell'utente, 05/10/2026: «pur poi scrollando, alla fine l'ultima card
dovrebbe preservare lo spazio sotto». Scorsa una colonna fino in fondo, l'ultima
card SHALL finire almeno 12 px sopra il composer flottante, e quindi sopra la
fila dei tasti del telefono e la sua fascia di sicurezza.

Lo spazio SHALL essere DERIVATO da ciò che copre la colonna (il bordo superiore
del composer misurato, più un respiro fisso), non scritto come costante: il
composer cresce col testo e con gli allegati, e sale quando sopra i tasti
compare la banda degli avvisi (`--mobile-transport-h`). Col composer nascosto il
pavimento SHALL essere la banda dei tasti (`--mobile-band-own-h`).

Misurato prima: col `pb-36` fisso l'ultima card finiva a 687 px e il composer
cominciava a 690 (3 px) a 390x844; con la banda degli avvisi alta 48 px la card
sarebbe finita sotto il composer.

#### Scenario: a riposo
- **GIVEN** una colonna che sfora, a 390x844 con la fascia inferiore a 34 px
- **WHEN** la si scorre fino in fondo
- **THEN** fra l'ultima card e il composer SHALL restare almeno 12 px

#### Scenario: la banda sopra i tasti cresce
- **GIVEN** la stessa colonna e `--mobile-transport-h` a 48 px
- **WHEN** la si scorre fino in fondo
- **THEN** il composer SHALL essere salito e fra l'ultima card e il composer SHALL restare almeno 12 px

### Requirement: KANBAN-MOBILE-05 — I chip delle card si leggono nel tema chiaro

Ogni chip colorato di una card (priorità, motivo del fermo, stato del dispatch,
etichette, segnali dal vivo) SHALL avere un contrasto del testo di almeno 4,5:1
in ENTRAMBI i temi. Le tinte `-300` nascono sul fondo scuro: nel tema chiaro il
testo SHALL usare una tinta scura della stessa famiglia.

Misurato prima, nel tema chiaro a 390x844: «Alta» 1,33:1, «ferma · dispatch
spento» 1,12:1.

#### Scenario: tema chiaro
- **GIVEN** la board nel tema chiaro con una card ad alta priorità ferma in Todo
- **WHEN** axe e il calcolo sui fondi composti leggono la colonna
- **THEN** nessun testo SHALL stare sotto il contrasto minimo

### Requirement: KANBAN-MOBILE-06 — La scheda del task, sotto lg, copre la board con un fondo opaco

Sotto `lg` la scheda del task (e il cassetto del coordinatore) è un overlay a
tutto schermo sopra le colonne. Il suo fondo SHALL essere opaco (alpha 1) anche
nel guscio desktop (`html.native-frost`), dove le superfici `pane-frost` sono
trasparenti per lasciar passare il vetro: un overlay non ha niente da
lasciar passare, ha sotto le card della board.

Misurato prima: sotto `native-frost` il fondo calcolato della scheda era
`rgba(0, 0, 0, 0)` a 375 e a 525 px, e le card della Board si leggevano sotto il
suo testo.

#### Scenario: scheda aperta in una finestra stretta
- **GIVEN** la board in una finestra larga 375 o 525 px, con `native-frost` sull'`html`
- **WHEN** si apre una card
- **THEN** il fondo calcolato di `task-detail-drawer` SHALL avere alpha 1

### Requirement: KANBAN-95 — Card a calendario

**Una ricorrenza della board SHALL creare una card normale all'ora giusta**, secondo una regola cron
a cinque campi nel fuso IANA scritto nella ricorrenza (di default quello del browser di chi la
crea). La card nasce nella colonna e con le etichette della ricorrenza, e da lì vale l'auto-dispatch
della board come per ogni altra card.

**Se la card nata dall'occorrenza precedente è ancora aperta** (non `done` né archiviata), **la
nuova SHALL essere saltata**, con il motivo scritto nell'ultimo esito della ricorrenza.

**Dopo uno spegnimento SHALL nascere al massimo UNA card** per le occorrenze perse, non una per
ciascuna. Un riavvio non perde né duplica un'occorrenza: lo stato vive nel database, non in memoria.

**Ogni occorrenza del calendario locale SHALL dare al massimo una card**, anche col cambio d'ora:
l'orario ripetuto d'autunno ne dà una, quello inesistente di primavera nessuna.

**Dalla board si SHALL vedere e gestire ogni ricorrenza:** interruttore acceso/spento, prossima
esecuzione nel suo fuso, ultimo esito (creata, saltata e perché), modifica ed eliminazione.

#### Scenario: la card nasce al tick giusto
- **GIVEN** una ricorrenza «ogni lunedì alle 9» a Roma
- **WHEN** l'orologio arriva a lunedì 9:00
- **THEN** SHALL nascere una card, e non prima di quell'ora

#### Scenario: la precedente aperta fa saltare la successiva
- **GIVEN** la card del lunedì precedente è ancora aperta
- **WHEN** arriva il lunedì successivo
- **THEN** nessuna card SHALL nascere, e l'ultimo esito SHALL dire «saltata» col motivo

#### Scenario: tre settimane spento, una card sola
- **GIVEN** il server è rimasto spento per tre lunedì
- **WHEN** riparte
- **THEN** SHALL nascere una sola card

### Requirement: KANBAN-96 — Sbirciata della sessione dalla card

Una card legata a una sessione SHALL mostrare al passaggio del mouse, al tocco prolungato o al
fuoco da tastiera un riquadro con lo stato, la durata, lo strumento corrente se noto, le ultime
massimo tre righe dell'ultimo messaggio dell'agent e token o costo già disponibili. Il riquadro
SHALL aggiornarsi mentre resta aperto e SHALL leggere i dati esistenti senza chiedere un riassunto
a un modello. A riquadro chiuso non SHALL partire alcun polling.

#### Scenario: la sbirciata segue il turno senza aprire la sessione
- **GIVEN** una card con un agent che sta producendo messaggi
- **WHEN** si passa sulla card senza aprire la sessione
- **THEN** il riquadro SHALL mostrare lo stato e le ultime righe, e SHALL aggiornarle mentre il turno avanza

#### Scenario: il riquadro aperto non consuma il clic successivo
- **GIVEN** il riquadro aperto su una card
- **WHEN** si preme un controllo fuori dalla card, per esempio «Approva» nel cassetto
- **THEN** il controllo SHALL rispondere a quel primo clic

#### Scenario: una card senza sessione non mostra la sbirciata
- **GIVEN** una card senza sessione assegnata
- **WHEN** si passa sulla card
- **THEN** non SHALL apparire alcun riquadro di sessione

### Requirement: KANBAN-97 — La coda memoria è leggibile e una card può partire per scelta umana

**GET /api/dispatch/memory-queue SHALL restituire** la lettura memoria corrente e il suo orario, la sola soglia effettiva di avvio, le card in attesa con motivo `waiting-memory`, posizione nell'ordine reale di ammissione e totale, card in esecuzione con peso stimato, i principali consumatori con nomi leggibili e fino a due ore di letture tenute in memoria. Nessun dato della serie viene scritto nel database.

Il dispatcher SHALL inviare via `task:updated` il codice e la posizione di coda quando cambiano. Una card trattenuta dalla memoria SHALL avere `dispatchError: "waiting-memory"`, senza prosa tecnica, identificativi di processo o soglie multiple.

**POST /api/boards/:projectId/tasks/:taskId/start-anyway SHALL avviare solo la card scelta**, anche sotto la soglia memoria, conservandone il costo reale e tutte le altre guardie. Doppie richieste SHALL produrre un solo avvio e un solo commento «Partita per scelta dell'utente.»; una card non trattenuta dalla memoria SHALL ricevere HTTP 409.

Con zero lavoro Topics in esecuzione, il posto memoria già previsto SHALL restare limitato a una card per giro anche sulle board con check locali; la soglia e il tetto «per risorse» restano invariati.

#### Scenario: una card parte e le altre restano in ordine
- **GIVEN** memoria a 4,7 GB, una board con check locali e quattro card ordinate dal dispatcher
- **WHEN** il dispatcher esegue un giro
- **THEN** parte una card e la seconda è in coda come posizione 2 di 4 con motivo `waiting-memory`

#### Scenario: avvio manuale singolo
- **GIVEN** una card trattenuta dalla memoria
- **WHEN** l'owner invia due richieste concorrenti di avvio manuale
- **THEN** parte quella card una sola volta e compare un solo commento

#### Scenario: risposta senza dettagli tecnici
- **GIVEN** memoria simulata a 4,7 GB
- **WHEN** si legge l'API della coda
- **THEN** la risposta contiene una soglia, posizioni, consumatori leggibili e nessun identificativo o frase tecnica del pavimento

### Requirement: KANBAN-100 - Le missioni sono laterali: il testo arriva in una chat di progetto normale, barra inclusa

La chrome della kanban di un progetto SHALL offrire un solo comando «Missioni» che apre un menu di
preset. Ogni voce SHALL mostrare, prima della scelta, il nome, cosa fa e la riga che dice come si sa
che la missione è finita: è quella riga a distinguere una missione da un prompt.

Scegliere una missione SHALL consegnare il testo del preset, barra inclusa, al composer di una chat
di progetto NORMALE aperta accanto alla board, senza creare alcun tipo di sessione nuovo, alcuna
route dedicata e alcun profilo MCP. Il testo NON SHALL essere inviato: a mandare è chi usa l'app.
La board SHALL restare visibile: la sessione è accanto, non al posto suo. Una bozza già presente
nella chat bersaglio SHALL essere conservata, con la missione accodata.

#### Scenario: una bozza già scritta resta, la missione le va sotto
- **GIVEN** una chat di progetto con una bozza già nel composer
- **WHEN** si sceglie la missione «inbox 0»
- **THEN** il composer SHALL contenere prima la bozza intatta e poi il testo della missione, e nulla SHALL essere inviato

#### Scenario: una missione arriva nel composer con la sua barra
- **GIVEN** un'installazione di sviluppo, la kanban di un progetto e una chat di quel progetto
- **WHEN** si apre il menu «Missioni» e si sceglie «inbox 0»
- **THEN** il menu SHALL mostrare la riga di fine della missione, il composer della chat di progetto SHALL contenere il testo della missione con la sua barra, non inviato, e la board SHALL restare visibile

### Requirement: KANBAN-101 - Fuori da un'installazione di sviluppo il comando delle missioni non esiste

Il comando «Missioni» SHALL essere renderizzato solo quando `/api/system/status` riporta
`server.devReload`, cioè il file `topics-dev.json` in STATE_DIR, assente per costruzione in
un'installazione standalone. Senza quel flag il comando NON SHALL essere presente nel DOM: non
nascosto e non disabilitato. Il resto della chrome della board SHALL restare intatto.

#### Scenario: installazione utente, nessun comando
- **GIVEN** un'installazione senza il flag di sviluppo
- **WHEN** si apre la kanban di un progetto
- **THEN** il comando delle missioni SHALL avere zero nodi nel DOM e le colonne della board SHALL essere visibili

### Requirement: KANBAN-102 - Workflow della board: triage, AI review e human review, e chi apre chiude

Una board SHALL disegnare le colonne del suo workflow: un preset scelto per progetto, con un default
globale (`board_workflows`, riga `'*'`), il progetto che vince sul globale. Senza nessuna riga le
colonne SHALL essere le cinque di prima. Ogni colonna sta sopra uno dei cinque stati: `tasks.status`
non cambia, `tasks.stage` dice in quale colonna sta la card.

Sul preset `armonia` una card aperta da una persona SHALL nascere in Triage. Una consegna su una card
aperta da un agente o da un cron, da qualunque porta (l'agente o la consegna di sistema), SHALL andare
in AI review, e chi l'ha aperta SHALL esserne avvisato (la sua chat, o il coordinatore quando non c'è
una chat da svegliare). Da AI review la SHALL chiudere solo chi l'ha aperta o il coordinatore al suo
posto, con la prova; in Human review una card aperta da un agente o da un cron SHALL entrare solo con
una domanda per la persona, anche quando nasce già in review. Un promemoria su una card ferma in AI
review che non raggiunge nessuno SHALL essere ritentato. Solo ciò che aspetta una persona SHALL
contare per la tray e per l'attenzione. Tornando a un workflow senza AI review, o spostando la card su
una board che non ce l'ha, le card rimaste lì SHALL tornare alla colonna di default del loro stato; una
card chiusa che il land riporta in review SHALL aspettare la persona.

#### Scenario: una consegna senza domanda torna a chi ha aperto la card
- **GIVEN** il preset `armonia` e una card aperta da un agente
- **WHEN** la card viene consegnata senza `human_ask`
- **THEN** SHALL stare in AI review, non SHALL accendere l'attenzione, e chi l'ha aperta SHALL essere avvisato

#### Scenario: tornando al preset standard la card aspetta la persona
- **GIVEN** una card in AI review
- **WHEN** la board torna al preset `default`
- **THEN** la card SHALL stare in Review e l'attenzione SHALL contarla

### Requirement: KANBAN-103 - La richiesta che diventa card si conferma nella chat che l'ha chiesta

Quando una card è aperta da una chat o dal coordinatore, la chat d'origine SHALL ricevere una riga
d'assistente «È diventata una card» con titolo e link, senza avviare nessun turno, e il log attività
SHALL registrare da quale chat è arrivata. La riga SHALL essere una riga di servizio: nata a turno
aperto, sta sotto il resoconto e SHALL NOT contare come ultima parola della chat (verdetto di chiusura,
archiviazione automatica, anteprima).

#### Scenario: la card nasce a metà turno
- **GIVEN** un turno aperto che apre una card e poi chiude con «puoi chiuderla»
- **WHEN** il verdetto di chiusura legge la chat
- **THEN** SHALL leggere il resoconto del turno, non la riga della card

#### Scenario: la chat che ha chiesto lo sa
- **GIVEN** una chat di un progetto aperta
- **WHEN** l'agente apre una card dalla sessione di quella chat
- **THEN** la chat SHALL mostrare la riga con il titolo e il link alla card, e SHALL NOT partire nessun turno

### Requirement: KANBAN-104 — The drawer column carries words and one status line

The column of a task drawer SHALL show only words (the person, the agent, the
questions) and ONE status line that rewrites itself while the agent works. The
dispatcher's system chronicle SHALL live under «Details», never in the column.

#### Scenario: a working task
- **WHEN** the drawer of a working task is open
- **THEN** the column SHALL show zero system chronicle rows and one live status line
- **AND** the chronicle SHALL be readable under «Details»

### Requirement: KANBAN-105 — The Plan view: Project, Area, Milestone, Card, Sources over the board

The global board SHALL offer a «Piano» view that shows every open card ONCE,
under the milestone it serves (Project → Area → Milestone → Card → Sources).
The plan SHALL copy no card: status, counts and progress SHALL be computed from
the cards on every read. A card SHALL belong to at most one milestone, and only
to a milestone of its own project. Deleting an area or a milestone SHALL unlink
its cards, never delete them. Cards with no milestone SHALL show under «Da
collocare». Duplicates, cards delivered but open, cards with no owner and cards
idle for more than 7 days SHALL carry a visible signal.

#### Scenario: a card is linked twice
- **WHEN** a card already in milestone A is linked to milestone B
- **THEN** the card SHALL appear only under B

#### Scenario: a milestone of another project
- **WHEN** a card is linked to a milestone of another project
- **THEN** the request SHALL fail with 400 and the card SHALL stay where it was

### Requirement: KANBAN-106 - A request naming several projects is proposed before any card exists

When the text typed in the composer is a list (several lines naming projects), the composer SHALL show a
proposal with one row per card, its project, and sub-cards under their parent, and SHALL create nothing
until a valid confirmation. A request that is a single card SHALL keep creating that one card.

#### Scenario: two projects, one confirmation
- **GIVEN** a list request naming two projects
- **WHEN** the writer presses Enter
- **THEN** the proposal SHALL appear and zero cards SHALL exist
- **WHEN** the writer confirms
- **THEN** the ticked rows SHALL become cards, the parent first, each sub-card on its parent's project

### Requirement: KANBAN-108 - The board toolbar has a detail slider with three levels

The board toolbar SHALL offer one slider with three snap positions: projects with per-column counts (least
detail), vertical list, kanban board (most detail). It SHALL be draggable with snapping, operable with the
arrow keys, Home and End, and the chosen level SHALL be remembered.

#### Scenario: moving the slider
- **WHEN** the writer moves the slider to the first position
- **THEN** the board SHALL show only projects with their counts
- **WHEN** the writer presses End
- **THEN** the kanban board SHALL be shown

### Requirement: KANBAN-107 — The board groups by project and has a compact card, the same in Kanban and Plan

The cross-project board SHALL offer, beside the layout toggle, a control that
groups the cards BY PROJECT: one lane per project, each lane the same row of
workflow columns, headed by the project's icon and name, the fold chevron and
its count per column. A folded project SHALL stay folded in the Plan too (one
folded set for both views). A second control SHALL switch every card to a
COMPACT density (title, project or lane, session door, the foot with the live
state, a blocker), and the Plan SHALL draw that same compact card for every
root card the board holds. Both choices SHALL persist per viewer, in local
storage, like the layout. The full card SHALL stay unchanged.

#### Scenario: grouping and density survive a reload
- **GIVEN** the global board with cards from two projects
- **WHEN** the person turns on the grouping and the compact density
- **THEN** there SHALL be one lane per project with its count, every card SHALL be compact, and both SHALL survive a reload

#### Scenario: a folded lane is folded in the Plan
- **WHEN** the person folds a project's lane and opens the Plan
- **THEN** that project's tile SHALL show only its header

#### Scenario: a project is named the same in the lane and in the Plan
- **GIVEN** a registered project whose folder the picker does not offer
- **WHEN** the person groups the board by project and then opens the Plan
- **THEN** the lane and the Plan tile SHALL carry the same name and the two views SHALL list projects in the same order

#### Scenario: the projects waiting for the person come first, in both views
- **GIVEN** a project with a card in review and projects without one, the waiting one last by name
- **WHEN** the person reads the grouped board and then the Plan
- **THEN** the waiting project SHALL be first in both, and the rest SHALL follow by name, ties on the id

#### Scenario: a project nobody registered has one name
- **GIVEN** a card whose project is neither registered nor offered by the picker
- **WHEN** the board is grouped and the Plan is opened
- **THEN** the lane and the Plan tile SHALL carry the same name, taken from the id (the folder when the id is a path, the slug without its hash, a sentence when the id is a code)

#### Scenario: a compact card in review keeps the question it waits on
- **WHEN** a card in review has a pending question
- **THEN** the compact card SHALL show the question in at most two lines, with the usable quick replies when there are any

#### Scenario: a drop in another project's lane changes nothing
- **WHEN** a card is dropped in a lane of another project on the grouped board
- **THEN** the card SHALL keep its status and its project, and a notice SHALL say that a card stays in its own project

### Requirement: KANBAN-109 - A card in progress shows one progress line and a measure band

The body of a card in progress SHALL show ONE progress line: the last step of the running tool, or the first line of the agent's last word when no tool is running. An empty line SHALL NOT be shown. The model, the cost, the time and the last update SHALL live in a measure band that writes the whole model name, holds the «now» mark inside it, and stays visibly apart from the card in both themes, with text that reaches WCAG AA.

#### Scenario: a working card
- **WHEN** a task is in progress and a tool is running
- **THEN** the body SHALL show the tool step as its single progress line
- **AND** the measure band SHALL show the full model name and the time without cutting either

### Requirement: KANBAN-110 - A session route signs as its caller, not as the session named in the URL

The `/api/sessions/:sessionKey/...` and `/api/orchestrator-sessions/:sessionKey/...` routes SHALL take the signature from the session token the caller carries (`lib/session-token.ts`), never from the key in the path. A token of another session SHALL be refused with 403 on every write route; no token SHALL sign as an anonymous agent with no topic. The coordinator's routes SHALL refuse a missing token too. A delivery the server re-issues after its checks SHALL be signed again for the same coordinator.

#### Scenario: a forged signature
- **WHEN** an agent posts a comment on another session's route carrying its own token
- **THEN** the route SHALL answer 403 and no comment SHALL be written

#### Scenario: the coordinator's delivery after the checks
- **WHEN** the coordinator delivers to review with checks pending and stops polling
- **THEN** the server's re-issued PATCH SHALL be accepted and the card SHALL reach review

### Requirement: KANBAN-111 - A board agent cannot declare its own model

For a topic that is the agent of a board task, `model` SHALL change only from the interface (the interface mark and no agent credential, `lib/created-by.ts`). A PATCH from the agent's own credential naming a model SHALL be refused and the stored model SHALL stay.

#### Scenario: the agent claims a model
- **WHEN** the agent of a board task PATCHes its topic with a model
- **THEN** the route SHALL refuse it and the thread SHALL keep showing the model the interface set

### Requirement: KANBAN-112 — A card worked by a scheduled run is never dispatched

A card MAY carry `scheduled` (`{ by, at }`): a run outside Topics (a timed job of an assistant) does its work, `by` names who and `at` says when. While it is set the dispatcher SHALL NOT claim the card, SHALL NOT count it in the queue, and SHALL NOT give it a queue reason, whatever its column. The card front SHALL show who and when.

#### Scenario: a scheduled card in todo
- **WHEN** a card in todo carries `scheduled`
- **THEN** the claim SHALL return nothing, the other cards SHALL not count it ahead of them, and the card SHALL show «⏰ who · when»

#### Scenario: the schedule is removed
- **WHEN** `scheduled` is cleared on a card in todo
- **THEN** the card SHALL be claimable again

### Requirement: KANBAN-113 - A message says who really wrote it

A comment written through the API or the MCP SHALL NOT show the owner's name. The board route keeps the stored author `user` for a person's words (readers depend on it) and records the origin; the display SHALL name the origin («via API», «via MCP») for a `user` row whose origin is not the interface, and SHALL say it once. The signer of a board-route write SHALL be resolved in one place, `resolveRequestSigner`, from the credential and never from the body: the interface mark with no credential signs `user`; a session token sent together with the session key it was minted for (`X-Topics-Session-Key`) signs `agent:<topic id>`, checked with one HMAC and one lookup by session key, never by scanning the sessions; a session token without its key, or with another session's key, signs `agent:unidentified`; any other credential (`x-agent-token`, the daemon token, a bearer, a foreign session token) signs `agent:unidentified`, because every agent holds those, the assigned session included; no credential and no mark (a coordinator's curl, a script) signs `agent:unknown`. An agent signature SHALL be stored in one shape, `agent:<id>` with a lowercase prefix and no whitespace in the id, whatever spelling the writer used. A rejection SHALL be found by `pendingReopen` when signed `user` or `agent:<id>` with an id other than the assigned session's, compared by exact equality on that shape; the assigned session's own rejection SHALL NOT come back to it. `agent:unidentified` may be the assigned session and SHALL NOT be delivered; `agent:unknown` SHALL be delivered. A delivered rejection is recorded by its comment id in the resume envelope and SHALL be delivered at most once. A legacy bare `agent` author names nobody and SHALL NOT be delivered; legacy `agent: x` rows SHALL read as `agent:x`.

#### Scenario: a user comment from the API
- **WHEN** a comment with author `user` and origin `api` is drawn
- **THEN** the thread SHALL show «via API» once and not the owner's name

#### Scenario: a reject without the interface header
- **WHEN** a script posts a reject on the review route
- **THEN** the stored author SHALL be `agent:<id>` when its session token names a session, else `agent:unknown`, and the assigned agent SHALL receive the rejection after a restart

#### Scenario: the assigned agent rejects its own card
- **WHEN** the review route receives a reject carrying the assigned session's token
- **THEN** the stored author SHALL be `agent:<assigned topic id>` and `pendingReopen` SHALL return nothing after a restart

#### Scenario: a reject with a shared credential
- **WHEN** the review route receives a reject carrying `x-agent-token` or the daemon token and no session token with its key
- **THEN** the stored author SHALL be `agent:unidentified` and `pendingReopen` SHALL NOT deliver it after a restart
- **AND** the trade-off is explicit: a reject written this way by another agent on someone else's card does not come back after a restart; the live delivery to the running session still happens

### Requirement: REVIEW-BUTTONS-01 - A review button does what its label says

The composer of a landed card SHALL read as a plain note, not promise a turn to the agent. On a card whose agent never finished (turns exhausted, model refused) the send button SHALL carry the word of the send-back button, because that message restarts the agent. After a card is archived the open drawer SHALL show an "archived" chip in place of the status, a banner with a restore button, no live review decisions and no agent composer, and a message written on it SHALL stay a note that restarts nobody. A card closed by a person SHALL NOT return to review because a queued land failed or threw, and a person reopening it during the land SHALL be honoured. Next to "Approva" on a card whose branch holds commits outside main, the drawer SHALL say that the code stays out and that landing is the way to merge it. A card closed by its owner SHALL NOT be reopened by a programmatic caller without the explicit confirmation header (409 `closed_by_owner`); the interface, a deliberate click, is exempt.

#### Scenario: archived while the drawer is open
- **WHEN** a card open in the drawer is archived
- **THEN** the drawer SHALL show the archived banner and its restore button, and the review actions SHALL be gone

#### Scenario: approve on an unlanded branch
- **WHEN** the drawer shows a review card with an unmerged delivery
- **THEN** a note beside the decision buttons SHALL say that the approve button leaves the code out of main, naming the buttons with their current labels in the current language

### Requirement: KANBAN-114 - Heavy commands wait in one machine-wide line

Topics SHALL serve one line for heavy commands (tests, typechecks, builds, renders) that every harness on the machine can ask before running one. A request SHALL be admitted when a place is free and the machine has room, measured on available memory first and CPU second, never on how many agents exist; with nothing running the first request SHALL be admitted unless memory is critically low. A place held by a process SHALL live as long as that process does, and SHALL be freed when it dies. The client SHALL fail open: with Topics off, in error, or past the wait limit, the command runs.

The number of places SHALL follow the machine's cores (a third of them, never under two), and a 1-minute load per core over its own ceiling (2 per core, not the CPU percentage ceiling: the agents alone keep the load above 0.85 per core with CPU free) SHALL hold the line, the first holder included. The build of Topics itself (a release) SHALL wait in the same line.

What makes a command heavy SHALL be what it launches, not the words it contains: a tool named by `which`, `command -v`, a path, a package name or a text SHALL NOT enter the line. A command that sends a reply to a person (`jc s`, `jc send`) SHALL NOT enter it, whatever else it does. Both engines SHALL answer the same table of cases.

#### Scenario: a tool only named
- **WHEN** a command runs `which ffmpeg`, `command -v ffmpeg` or lists the path of the program
- **THEN** it SHALL run at once

#### Scenario: a reply to a person
- **WHEN** a command sends a reply with `jc s` while every place is held
- **THEN** it SHALL run at once

#### Scenario: a full line
- **WHEN** every place is held and another command asks
- **THEN** it SHALL wait, and SHALL be admitted as soon as a place frees

#### Scenario: a queue of processes
- **WHEN** the load is 7.5 per core and the CPU percentage is under its ceiling
- **THEN** no command SHALL be admitted

#### Scenario: background load with nothing running
- **WHEN** nothing is held, the load is 1.5 per core, the CPU is at 67% and memory is not low
- **THEN** the first request SHALL be admitted

#### Scenario: a command that stood in line
- **WHEN** a command of the native engine waited at least one second in line, whether it then got a place or gave up
- **THEN** its result SHALL say how long it waited, why, and how the wait ended

#### Scenario: a holder dies
- **WHEN** the process holding a place exits without releasing it
- **THEN** the place SHALL be freed and the next in line admitted

#### Scenario: Topics does not answer
- **WHEN** the client cannot reach Topics
- **THEN** the command SHALL run at once

### Requirement: KANBAN-115 - A redelivery supersedes the card's previous pull request and its live runs

When a card opens a pull request, the delivery flow SHALL close any other open pull request of the same card (found by the card tag in the title, never `main`) with a comment naming the new one, and SHALL cancel the live (queued or in progress) CI runs of that pull request. On a redelivery to the same branch it SHALL cancel the queued runs of older commits of that branch. Pull requests and runs of other cards and of `main` SHALL NOT be touched.

When the redelivered commit is bit-identical to the head of one of the card's own open pull requests, the flow SHALL reuse that pull request instead of pushing a new branch or opening a second one: no push, no `pr create`, no `pr close`, and the verdict SHALL come from that commit's own CI run.

#### Scenario: a redelivery on a new branch
- **WHEN** a card with pull request A on branch X is redelivered on branch Y
- **THEN** A SHALL be closed with a «superseded by» comment, its live runs cancelled, and the new pull request opened

#### Scenario: other cards and main
- **WHEN** another card has a live run, or `main` has one
- **THEN** neither SHALL be cancelled

#### Scenario: a redelivery of the identical commit on a new branch
- **GIVEN** a card's open pull request already measures commit X
- **WHEN** the card is redelivered with the same commit X on a new branch
- **THEN** that pull request SHALL be reused as-is and the verdict SHALL come from its CI run, with no push, no new pull request and no close

#### Scenario: the draft opened when the card goes to review
- **GIVEN** a card whose earlier rounds left draft pull requests tagged with its card tag on other branches
- **WHEN** the board publishes the card's branch and opens (or finds) its draft
- **THEN** the draft title SHALL carry the card tag (an existing draft of that branch without it SHALL be retitled), the card's drafts of earlier rounds SHALL be closed with a «superseded by» comment, and pull requests of other cards, untagged ones, ones marked ready or in the merge queue, `main` and the current branch SHALL NOT be touched; the cleanup SHALL run in the background and SHALL NOT delay the review answer

#### Scenario: the branch tip is already merged
- **GIVEN** a pull request merged into the default branch whose head is the tip of the card's branch on origin
- **WHEN** the board publishes the card's branch for review
- **THEN** no draft SHALL be opened and the card SHALL close as done with that pull request as its proof; a card reopened after that merge, or one with open steps, SHALL NOT be closed by it; a branch with commits beyond the merged head SHALL get its draft, and an unreadable lookup SHALL open the draft as for any branch

### Requirement: KANBAN-117 - A card in done is never picked up again

A card in `done` SHALL NOT go back to the queue: `release` with `requeue` SHALL leave its status as it is, and a system delivery or a deferral SHALL NOT move it. A remote run still alive when the card is closed SHALL be cancelled on the node and its `dispatchState` cleared, and a report or a bundle that arrives afterwards SHALL NOT reopen the card.

#### Scenario: closed while a remote attempt is queued
- **WHEN** a card is moved to done and its attempt is then released with requeue
- **THEN** the card SHALL stay done and the claim SHALL not return it

#### Scenario: closed while the node is working
- **WHEN** a card is moved to done while its run on a node is alive
- **THEN** the next poll SHALL send the cancel, clear `dispatchState`, and the card SHALL stay done

### Requirement: KANBAN-116 - A permanent "this machine only" pin without a reason is swept, not left standing

A card's `stayLocal` pin with no `stayLocalUntil` SHALL be decided at boot by a sweep that classifies the card's text and description: a card naming a mac-only surface (tray, hub, launchd, a local-only process) SHALL keep its pin, and any other card SHALL have the pin cleared with exactly one reason comment recorded on the card. A pin a person set through the API with its own typed reason SHALL NOT be touched by a later sweep pass, and a second sweep pass over an already-decided card SHALL write nothing.

#### Scenario: a pure-code card with a permanent pin
- **WHEN** the sweep runs over a card with `stayLocal=1`, no `stayLocalUntil`, and text/description naming nothing mac-only
- **THEN** the pin SHALL be cleared and a reason comment SHALL be recorded on the card

#### Scenario: a card naming a mac-only surface
- **WHEN** the sweep runs over a card whose text or description names the tray, the hub, launchd or a local-only process
- **THEN** the pin SHALL stay, and no comment SHALL be written

#### Scenario: a repeated sweep
- **WHEN** the sweep runs a second time over a card it already decided
- **THEN** it SHALL write nothing further

### Requirement: KANBAN-118 - Every dispatcher log line carries its time

Every line the dispatcher writes to the server's standard output or error SHALL start with an ISO-8601 timestamp, before the `[dispatcher]` prefix, so a wait (a held card, a card waiting for memory, a node that does not wake) can be dated from the log alone. The rest of the line SHALL keep its format.

#### Scenario: a dispatcher line in the server log
- **WHEN** the dispatcher logs a message with no injected logger
- **THEN** the written line SHALL match `<ISO timestamp> [dispatcher] <message>`

### Requirement: BOARD-POLICY-01 — Una card `visibile` non consegna senza anteprima, e le altre classi non cambiano

Una card che la board ha **gia' etichettata** `visibile` (`deriveCloser`: tocca
`client/src/**` fuori dai test) tocca una superficie che il reviewer apre per
GUARDARLA. Il passaggio a `review` si rifiuta finche' `previewImage` e' vuota.

Il perimetro e' stretto di proposito. Chiedere una prova a ogni card fabbrica
artefatti su consegne che non hanno niente da mostrare: e' cosi' che un cancello
comincia a produrre evidenza per se stesso invece che per chi legge.

#### Scenario: la card visibile senza anteprima
- **GIVEN** una card con l'etichetta `visibile` e `previewImage` vuota
- **WHEN** un agente la porta in `review`
- **THEN** il server risponde **409** con codice `review_needs_preview`
- **AND** il messaggio dice cosa fare (`previewImage=<percorso>`), non solo cosa manca
- **AND** la card NON si muove

#### Scenario: la stessa card, con l'anteprima
- **GIVEN** la stessa card dopo `update_task(previewImage=…)`
- **WHEN** viene riportata in `review`
- **THEN** entra in review

#### Scenario: le altre classi passano intatte
- **GIVEN** una card `decisione`, una `invisibile`, una con la sola etichetta di
  genere `feature`, e una **senza ancora nessuna etichetta**
- **WHEN** vengono portate in `review` senza anteprima
- **THEN** entrano tutte in review
- **AND** in particolare la card senza etichetta non viene trattenuta: il cancello
  risponde su cio' che e' SCRITTO, mai su cio' che indovina verra' scritto

### Requirement: BOARD-POLICY-02 — Le attese del pavimento si contano, e l'invariante resta

Quando il pavimento delle risorse trattiene la coda, il fermo si conta: quante
volte (`episodes`) e per quanto (`heldMs`), con la finestra da cui si conta
(`since`). Il valore e' leggibile da `GET /api/boards/:projectId/settings`.

E' una MISURA, non una leva: nessuna card parte che prima non sarebbe partita,
`dispatchFanOut` resta un agente per card, e nessuna guardia viene allentata. Si
misura prima di promettere, perche' uno SLO scritto senza questo numero sarebbe
una promessa a intuito.

#### Scenario: un fermo e' un episodio, non una raffica di letture
- **GIVEN** una coda con card pronte e la memoria che scende sotto il pavimento
- **WHEN** il pavimento viene riletto diciotto volte di seguito mentre e' sotto
- **THEN** l'episodio contato e' **uno**, non diciotto
- **AND** `holding` e' vero e `heldMs` include l'episodio in corso
- **AND** nessuna card e' partita durante il fermo

#### Scenario: la risalita chiude l'episodio, una seconda discesa ne apre un altro
- **GIVEN** un episodio in corso
- **WHEN** le risorse rientrano sopra il pavimento
- **THEN** `holding` torna falso e il tempo resta contato
- **AND** una discesa successiva conta un episodio nuovo, non il proseguimento

#### Scenario: il primo episodio di ogni avvio e' il warm-up
- **GIVEN** un server appena avviato, con la finestra della memoria vuota
- **WHEN** il pavimento trattiene la coda finche' non ha letture da guardare
- **THEN** quel fermo e' contato come episodio, perche' e' un fermo vero
- **AND** chi legge `episodes` deve sapere che il primo e' garantito a ogni boot:
  e' la ragione per cui `since` e' esposto accanto al conteggio

### Requirement: KANBAN-98 - Il feed globale si rivalida invece di riscaricarsi

Il feed globale (`GET /api/all-boards/tasks`) SHALL portare un ETag calcolato sul
corpo, e una richiesta che rimanda lo stesso valore in `If-None-Match` SHALL
ricevere un 304 senza corpo. La risposta SHALL restare `no-store` e SHALL esporre
l'ETag a CORS: l'app desktop legge da `tauri://localhost`, e per il suo fetch un
header non esposto vale `null`.

Il client SHALL rimandare l'ETag a ogni rilettura del feed intero, e su 304 SHALL
riusare le righe dell'ultimo 200, lo stesso array, così il confronto dello store si
ferma alla prima identità. Le letture d'avvio SHALL salvare l'ETag senza mandarlo:
passano dal coalescer dell'app, che condivide una richiesta fra più chiamanti, e un
304 non deve rispondere a un ETag che il chiamante non teneva. Una lettura fallita SHALL
restare un errore, e quella dopo SHALL rivalidare ancora. Le letture filtrate
(`?status=`) NON SHALL rivalidare.

PERCHÉ: ogni finestra aperta rilegge questo feed a ogni evento, fino a 70 volte
l'ora da ~155 KB (log del server, 13-14/10), e una rilettura senza cambi lo
scaricava, parsava e confrontava lo stesso.

#### Scenario: board ferma
- GIVEN la board globale aperta, nessuna card che cambia
- WHEN un evento chiede una rilettura
- THEN la richiesta porta l'ETag dell'ultimo 200 e torna 304

#### Scenario: card nuova dopo un 304
- GIVEN un 304 appena ricevuto
- WHEN un task nasce sul server
- THEN la lettura torna 200 con un ETag nuovo, e la card compare e resta

### Requirement: KANBAN-84 - L'e2e di una consegna lo misura la CI della PR sul commit consegnato, mai un browser su questa macchina

Una board SHALL poter dichiarare fra i suoi check la riga `github-ci:e2e`
(`E2E_CI_CHECK`). Fino al 15/09/2026 il check e2e della board era
`bun run check:e2e-touched`, che lancia Playwright con Chromium nel worktree
dell'agente: quella notte gli agenti hanno scaricato `chromium-1217` nella cache di
questo Mac per farlo girare, contro la regola della postazione. La stessa misura, e
di più, gira già nella CI di ogni pull request.

**La suite unit.** Una board SHALL poter dichiarare anche la riga `github-ci:unit`
(`UNIT_CI_CHECK`, nome `unit-ci`) al posto di `test:unit`. Il 15/09/2026 una card
dentro `test:unit:shards` teneva sul Mac un albero da 2,4 a 11 GB, e la stessa suite
gira nel job `check` di ogni pull request. Il suo verdetto SHALL venire dalla stessa
run che legge la riga e2e, e SOLO dalla conclusione del passo `Unit + integration
tests` del job `check`: VERDE solo con quel passo `success` su quel commit; ROSSO con
`failure`, e il referto SHALL portare il comando del log del job `check`; NON
MISURATO con il passo saltato, annullato o assente, o con il job `check` finito prima
del passo. Il passo SHALL essere letto appena è concluso, anche con il resto del job
ancora in corso. Con entrambe le righe dichiarate la consegna SHALL fare UNA spinta,
aprire o riusare UNA PR e usare UN solo giro di sondaggi per le due righe; ogni riga
SHALL avere il suo esito, e una riga ancora in attesa alla scadenza SHALL essere «non
misurato» senza toccare l'esito dell'altra. Il testo di un rosso SHALL dire che sono
rossi i test unit della CI. L'envelope di kickoff di una board con la riga SHALL dire
che la suite unit intera si legge dalla CI della PR, che su questa macchina non si
lancia `test:unit` né `test:unit:shards`, e che `bun test <file>` mirato resta
ammesso; con la sola riga unit la riga e2e dell'envelope SHALL restare quella di una
board che non misura l'e2e.

**Il commit.** La misura SHALL riguardare ESATTAMENTE il commit su cui la board ha
misurato i comandi (quello dopo il riallineamento su main). Il server, e mai
l'agente, SHALL spingere quel commit sul ramo della card
(`<sha>:refs/heads/<ramo>`, non `HEAD`) e SHALL aprire una pull request in bozza
verso main, o riusare quella aperta per quel ramo. Titolo e corpo NON SHALL
contenere il testo della card: ramo, id corto e commit corto bastano. Una spinta
rifiutata perché il ramo remoto non avanza SHALL forzare solo se la testa remota
compare nel reflog del ramo locale, con quella testa come lease; altrimenti
qualcun altro ha scritto sul ramo, il ramo remoto NON SHALL essere toccato e
l'esito SHALL essere «non misurato».

Una consegna senza commit propri oltre main NON SHALL spingere niente né aprire PR,
e SHALL essere verde con la nota «nessun commit proprio oltre main»: la domanda del
check è l'e2e di ciò che la consegna cambia, e fermarla fermerebbe le consegne che
non cambiano file (10 su 129 misurate col check di prima, che rispondeva verde).

**Il verdetto.** SHALL venire dalla run più recente (`id` più alto) del workflow
`.github/workflows/ci.yml`, evento `pull_request`, con `head_sha` uguale al commit,
e SOLO dai job `prepare-e2e` ed `e2e (N)`:
- VERDE solo se esiste almeno un job e2e e sono tutti conclusi `success`;
- ROSSO se sono tutti conclusi e almeno uno è `failure`: il referto SHALL nominare
  ogni job rosso e il comando che ne stampa il log
  (`gh run view --job <id> --log-failed -R <repo>`), insieme al link della PR e
  della run;
- NON MISURATO in ogni altro caso, con il motivo in testa al referto e l'uscita 97
  di KANBAN-15: nessuna run per quel commit, run annullata o superata,
  `prepare-e2e` non verde, un job e2e annullato, saltato o scaduto senza nessun
  `failure`, nessun job e2e nella run, una PR in conflitto con main, `git` o `gh`
  assenti o non autenticati, cinque letture di fila fallite, nessun verdetto entro
  60 minuti dalla spinta.

Un verdetto SHALL valere solo per il commit che ha misurato. Una gamba di consegna
arrivata con la testa del worktree su un altro commit, mentre la corsa del commit
precedente è ancora viva, NON SHALL portarsi via il verdetto (né il nulla) di quella
corsa: SHALL rispondere 202 `review_checks_running`, e la gamba dopo SHALL misurare la
testa attuale. L'attesa della CI arriva a 60 minuti, e senza questa regola una card
entrava in review, e poi landava, su un commit che nessun check aveva visto.

Un lettore della CI che lancia un'eccezione diversa dallo spegnimento SHALL dare
«non misurato» con il messaggio dell'eccezione: prima diventava il nulla di una corsa
esplosa, che la consegna legge come «nessun check», e la card entrava in review senza
verdetto e2e. Una risposta di GitHub che esce 0 senza l'elenco atteso
(`workflow_runs`, `jobs`) SHALL contare come lettura fallita.

La spinta SHALL passare dalla guardia `pre-push` del repository anche quando parte da
un worktree, con l'elenco dei nomi tolti dalla storia letto dal checkout principale
(il file non è tracciato, e un worktree non ne ha una copia): fino al 15/09/2026 da un
worktree la guardia non trovava l'elenco, usciva 0 e la consegna pubblicava i commit
intermedi prima della review. Una spinta fermata dalla guardia SHALL essere «non
misurato», e il ramo remoto NON SHALL riceverla.

Il testo di un «non misurato» della CI NON SHALL consigliare di installare le
dipendenze del worktree, e il testo di un rosso SHALL dire che sono rossi gli e2e
della CI invece di un codice di uscita.

**L'attesa.** Mentre aspetta la CI la corsa SHALL restituire la sua corsia (KANBAN-15),
NON SHALL avere un processo figlio vivo fra un sondaggio e l'altro, e il turno della
card NON SHALL prenotare memoria nell'ammissione del dispatcher. SHALL restare una
corsa viva: la consegna risponde 202 `review_checks_running`, il giudice del silenzio
e lo spazzino dei tool la leggono come attesa nostra, e uno spegnimento del server la
interrompe senza verdetto (fra un sondaggio e l'altro se ne accorge entro un secondo). Il client di `update_task` SHALL aspettare
più a lungo della scadenza della CI sommata al giro locale più lento misurato (29,2
minuti fra il 08/09 e il 15/09/2026). Il primo sondaggio SHALL essere immediato, così
che dopo un riavvio la run dello stesso commit si legga senza rispingere e senza
aspettare.

**I testi.** Quando la board dichiara la riga, l'envelope di kickoff SHALL dire
all'agente che: i comandi locali sono quelli elencati; l'e2e gira sulla CI dopo la
spinta del server, sul commit esatto; il ramo diventa pubblico in quel momento; su
questa macchina non si lancia Playwright né un browser e non se ne installa uno;
`bun run check:e2e-touched --list` mostra le spec toccate; un rosso torna col nome del
job e il comando del log; un «non misurato» non è un rosso ma tiene la card fuori dalla
review. La riga NON SHALL comparire fra i comandi da eseguire, né nel kickoff né in
quello di fan-out. `docs/board-protocol.md` SHALL portare la stessa regola.

**Anche senza la riga.** Ogni envelope di kickoff, di qualunque board, SHALL dire
all'agente che su questa macchina non lancia `check:e2e-touched` (tranne `--list`),
`playwright test`, build del client fatte per gli e2e, né installa o avvia un browser,
in primo piano o in background; che l'e2e lo scrive o lo cambia nella spec; e che
`bun test <file>` mirato resta ammesso. Il 15/09/2026, in 15 ore, gli agenti avevano
lanciato da sé 21 `check:e2e-touched`, 71 `playwright test` e 27 build del client, 99
su 119 in background con `&`, e la board li rifaceva alla consegna.

Chi misura quella spec SHALL dirlo una riga sola, secondo la board. Con la riga
`github-ci:e2e`: la CI del ramo, letta dalla board alla consegna. Senza: l'envelope
NON SHALL affermare che la board legge una CI, e SHALL dire che questa board non misura
l'e2e, che nessuno spinge il ramo alla consegna, e di scrivere nel commento di consegna
il percorso della spec cambiata (la misura la CI del progetto quando il ramo si
pubblica, o il PC). Il fan-out dice lo stesso nel suo resoconto finale. Il 15/09/2026
le board di quattro altri progetti non dichiaravano la riga, e la regola di
prima diceva a tutti che la board leggeva la CI del ramo.

Il ramo video della regola dell'anteprima NON SHALL nominare Playwright,
`recordVideo` o Chromium in nessuna forma, nemmeno per un'altra macchina. Una tab del
task che nessuna finestra mostra gira in un browser headless avviato su questa
macchina, e `screencapture -R` filmerebbe lo schermo di chi lavora: la clip SHALL
essere `screencapture` di una superficie già a schermo, per una pane browser solo dopo
`browser_focus_tab`; altrimenti la prova del comportamento SHALL essere la sua spec
e2e, nominata nel commento di consegna, con uno screenshot o un diagramma come
anteprima.

#### Scenario: tutti i job e2e verdi sul commit consegnato
- **GIVEN** una board con `true` e `github-ci:e2e`, e una run `pull_request` del commit consegnato con `prepare-e2e` ed `e2e (1)`..`e2e (4)` conclusi `success`
- **WHEN** la card consegna
- **THEN** la card SHALL entrare in review con `checksState: pass`
- **AND** il referto della riga SHALL portare il link della PR e della run

#### Scenario: il passo unit verde sul commit consegnato
- **GIVEN** una board con `true` e `github-ci:unit`, e il passo `Unit + integration tests` del job `check` concluso `success` nella run `pull_request` del commit
- **THEN** la riga SHALL essere verde, anche con altri passi del job ancora in corso o rossi

#### Scenario: il job check finisce prima del passo unit
- **GIVEN** il job `check` concluso `failure` nella preparazione, con il passo unit `skipped` o assente
- **THEN** la riga unit SHALL essere «non misurato», MAI verde

#### Scenario: e2e e unit dalla stessa spinta
- **GIVEN** una board con `github-ci:unit`, `true` e `github-ci:e2e`, il passo unit concluso al secondo sondaggio e i job e2e al quarto
- **THEN** il commit SHALL essere spinto una volta, la PR aperta una volta, e le due righe SHALL arrivare nell'ordine dichiarato dopo i comandi locali
- **AND** un lettore che risponde senza la riga unit SHALL dare `unknown`, mai `pass`

#### Scenario: una run verde di un altro commit non vale
- **GIVEN** una run verde il cui `head_sha` è un altro commit, oppure una run `push` verde dello stesso commit, e nessuna run `pull_request` del commit consegnato
- **THEN** l'esito NON SHALL essere verde

#### Scenario: la run più recente è annullata
- **GIVEN** due run `pull_request` dello stesso commit, la più vecchia verde e la più recente annullata
- **THEN** l'esito SHALL essere «non misurato»

#### Scenario: un job e2e rosso
- **GIVEN** `e2e (2)` concluso `failure` e gli altri `success`
- **THEN** l'esito SHALL essere `fail`, la risposta alla consegna SHALL essere 409 `review_needs_green_checks`
- **AND** il testo SHALL contenere `e2e (2)` e il comando `gh run view --job <id> --log-failed`

#### Scenario: gli shard non sono partiti
- **GIVEN** `prepare-e2e` concluso `failure` e i job e2e `skipped`
- **THEN** l'esito SHALL essere «non misurato», e il motivo SHALL nominare `prepare-e2e`

#### Scenario: GitHub non risponde o `gh` non è autenticato
- **GIVEN** `gh` che esce con un errore di autenticazione quando cerca la PR
- **THEN** l'esito SHALL essere «non misurato» subito, senza sondare le run

#### Scenario: la CI non finisce
- **GIVEN** job e2e ancora in corso per 60 minuti dalla spinta
- **THEN** l'esito SHALL essere «non misurato» con il link della run, e MAI verde

#### Scenario: la PR è in conflitto con main
- **GIVEN** nessuna run del commit dopo 5 minuti e la PR `CONFLICTING`
- **THEN** l'esito SHALL essere «non misurato» con il conflitto come motivo, prima della scadenza

#### Scenario: un ramo remoto scritto da qualcun altro
- **GIVEN** una spinta rifiutata e una testa remota che il reflog del ramo locale non contiene
- **THEN** il server NON SHALL forzare, e l'esito SHALL essere «non misurato»
- **AND** con una testa remota che il reflog contiene, il server SHALL forzare con quella testa come lease

#### Scenario: la testa cambia durante l'attesa della CI
- **GIVEN** una consegna su `abc1234` con la CI in attesa, e la testa del worktree passata a `def5678`
- **WHEN** arriva una seconda gamba e poi la CI di `abc1234` risponde verde
- **THEN** la seconda gamba SHALL rispondere 202 e la card SHALL restare `in_progress`
- **AND** la gamba dopo SHALL chiedere la CI di `def5678`, e la card SHALL entrare in review con `checksCommit` `def5678`

#### Scenario: il lettore della CI lancia un'eccezione
- **GIVEN** un lettore che lancia `TypeError`, oppure `gh api` che esce 0 con `{"total_count":0}`
- **THEN** l'esito SHALL essere «non misurato» e la consegna SHALL rispondere 409, con la card `in_progress`

#### Scenario: la guardia dei nomi ferma la spinta da un worktree
- **GIVEN** un worktree con un commit intermedio che contiene un nome dell'elenco del checkout principale, tolto dal commit dopo
- **THEN** la spinta SHALL fallire, l'esito SHALL essere «non misurato», nessuna PR SHALL essere aperta e il ramo remoto NON SHALL esistere

#### Scenario: una consegna senza commit propri
- **GIVEN** un ramo senza commit oltre main
- **THEN** il server NON SHALL spingere né aprire una PR, e la riga SHALL essere verde con la nota

#### Scenario: un rosso locale non spinge niente
- **GIVEN** un comando locale rosso
- **THEN** la CI NON SHALL essere letta e il commit NON SHALL essere spinto

#### Scenario: l'attesa non costa memoria all'ammissione
- **GIVEN** due card in attesa della CI e una terza in coda, con una prenotazione di memoria che per le prime due la terrebbe ferma
- **THEN** la terza SHALL partire

#### Scenario: lo spegnimento durante l'attesa
- **GIVEN** una consegna in attesa della CI
- **WHEN** il server ferma i check
- **THEN** la risposta SHALL essere 202 `review_checks_running`, la card SHALL restare `in_progress` e nessun verdetto SHALL essere scritto

#### Scenario: l'envelope non manda a lanciare l'e2e qui
- **GIVEN** una board che dichiara `bun run typecheck` e `github-ci:e2e`
- **THEN** il kickoff SHALL elencare `bun run typecheck` fra i comandi, NON SHALL elencare `github-ci:e2e`, e SHALL dire che l'e2e gira sulla CI e che qui non si lancia un browser

#### Scenario: l'envelope vieta l'e2e locale anche a una board senza la riga
- **GIVEN** una board che dichiara solo `bun run typecheck`
- **THEN** il kickoff SHALL dire di non lanciare `check:e2e-touched`, `playwright test` e le build del client per gli e2e su questa macchina, e che `bun test <file>` resta ammesso
- **AND** il kickoff SHALL dire che questa board non misura l'e2e e di nominare la spec nel commento di consegna, e NON SHALL dire che la board legge la CI
- **AND** il ramo video della regola dell'anteprima NON SHALL contenere `playwright`, `recordVideo` o `chromium` in nessuna forma, e SHALL legare `screencapture` a una superficie già a schermo e a `browser_focus_tab`

### Requirement: KANBAN-85 — Con lo swap sostenuto Topics congela il comando più pesante lanciato da un agente in background, mai il CLI né il server, e la sessione si copre di brina

Con lo swap sostenuto (KANBAN-75) e DOPO il freno dei check (KANBAN-15), il
server SHALL congelare (SIGSTOP) l'albero di processi del comando più pesante che
un agente ha lanciato in BACKGROUND o che il runtime nativo sta eseguendo per lui,
finché non c'è memoria. Un SIGSTOP non restituisce memoria: quello che compra è
che l'albero fermo non tocca più pagine, e quell'effetto SHALL essere misurato per
ogni congelamento (sotto).

**CHI PUÒ ESSERE CONGELATO, per prova e mai per forma.** Un `Bash` di Claude Code
SHALL essere candidato solo se il payload `PreToolUse` del suo CLI lo ha
dichiarato `run_in_background`; un comando del runtime nativo solo se
`runCommand` lo ha registrato con la sessione che lo possiede. Un comando in
PRIMO PIANO NON SHALL mai essere congelato — il suo CLI lo uccide alla scadenza
del tool su un orologio che durante il fermo continua a correre, quindi
congelarlo è ucciderlo con passi in più — e un payload assente o non riconosciuto
SHALL valere come primo piano. Un figlio che nessun record spiega SHALL essere
registrato nel log e mai segnalato.

I comandi in primo piano SHALL essere tenuti come INSIEME, uno per chiamata, e
una voce SHALL sparire solo con il `PostToolUse` della SUA chiamata: né il
`PostToolUse` di un altro strumento né l'arrivo di un `Bash` di background
SHALL cancellarla. Il confronto fra un comando registrato e la riga di `ps`
SHALL avvenire in un solo alfabeto — la riga senza le virgolette che `eval
'<cmd>'` le impone, il record con gli escape che `ps` stampa al posto dei byte
che non può scrivere (`\012` per un a capo, `\011` per un tab, `M-` per i byte
non ASCII) — perché un comando che non combacia con la propria riga è un
comando scambiato per un altro.

Senza un'identità leggibile non si congela: se `ps` non risponde, in quel
battito NESSUN albero SHALL essere candidato e nessun segnale SHALL partire (il
conteggio dei congelamenti vive per identità, e un'identità non letta non si
ritrova più allo scongelamento). Allo stesso modo un albero i cui peer di rete
non sono stati misurati — `lsof` che non risponde, che non è «nessuno è
collegato» — SHALL essere saltato per il prossimo candidato.

**CHI NON SHALL MAI RICEVERE UN SEGNALE:** il server e ogni membro del suo gruppo
di processi (il comando nativo è un figlio del server e ne condivide il gruppo:
un segnale al gruppo fermerebbe Topics, e un server fermo è l'unico che potrebbe
scongelare); i sidecar e il ponte PTY; ogni CLI di agente e i suoi MCP, LSP e
aiutanti; un albero che contiene un altro CLI; un albero con un peer di rete
ESTABLISHED fuori da sé; le pane shell di una persona. Un gruppo SHALL essere
segnalato SOLO se nessuno dei suoi membri è nell'insieme di guardia; se un pid da
segnalare finisce nell'insieme di guardia, NESSUN segnale SHALL partire e il
congelatore SHALL spegnersi per la vita del processo.

**IL PIÙ PESANTE** SHALL essere misurato sul footprint dell'albero più i servizi
XPC attribuiti (una pagina WebKit non vive nell'albero: su un runner macOS,
16/09/2026, un albero da 0,057 GB ne aveva 0,383 di WebContent, GPU e Networking),
con un pavimento di 0,5 GB e almeno 0,1 core nell'ultimo intervallo. Un servizio
XPC SHALL essere attribuito solo se il suo eseguibile sta sotto la radice di
installazione dell'app che possiede il dominio launchd.

**SCONGELAMENTO.** La CALMA DA SOLA NON SHALL scongelare (la calma è ciò che il
congelamento produce). SHALL scongelare: la memoria tornata (minimo dei 2 minuti
sopra il pavimento più il residente dell'albero), il NESSUN EFFETTO (fra 120 e
180 s, letture di pagine rilette >= 0,8 volte quelle del congelamento: il thrash
non era suo, e non SHALL essere ricongelato nello stesso episodio), i 10 MINUTI,
il padrone sparito, lo spegnimento e il registro al boot. Dopo DUE congelamenti
lo stesso albero va fino in fondo, e il conteggio SHALL sopravvivere a un riavvio
del server.

**IL REGISTRO.** Ogni pid SHALL essere scritto su disco (tmp, fsync, rename) PRIMA
del suo SIGSTOP, con l'identità (`lstart`) che distingue un pid riciclato. Al boot
ogni albero ancora in registro SHALL essere continuato prima che il segnale di
memoria riparta, saltando le identità che non corrispondono; allo spegnimento
SHALL essere scongelato prima che i check vengano uccisi, perché un processo fermo
tiene il suo SIGTERM finché non è continuato.

Un `ps` MUTO NON È UN ELENCO DI PID RICICLATI. Se al boot le identità non si
possono leggere, ogni pid registrato SHALL comunque ricevere SIGCONT (un SIGCONT
a un processo che gira non fa niente) e il registro SHALL essere TENUTO: è
l'ultima copia di quei numeri, e svuotarlo lascerebbe un albero fermo senza
nessuno che li conosca. Il registro SHALL essere svuotato solo dopo un boot in
cui `ps` ha risposto.

**GLI OROLOGI DEL SILENZIO.** Il tempo di congelamento è un'attesa NOSTRA: il
rilevatore di stallo SHALL rientrare, lo spazzino degli stream SHALL scalarlo
dall'età del tool, il timer del bash nativo SHALL fermarsi e ripartire con il
tempo che restava, il parcheggio della PTY SHALL rifiutare, e lo stop di una
sessione SHALL scongelare prima di uccidere.

**COSA VEDONO AGENTE E PERSONA.** All'agente SHALL essere detto che il comando è
stato congelato e per quanto, nel suo stesso canale (la riga del tool nativo, il
file di output della shell in background), perché un timeout scaduto durante il
fermo è un effetto del congelamento e non un difetto del codice. Alla persona:
brina sulla card, sulla riga della sidebar e sulla tab, anello e riga in flusso
sulla pane, con il comando, i GB e la ragione; una voce nella cronologia delle
notifiche per il congelamento e per la ripresa; una nota di servizio nel thread
della card. La brina NON SHALL formare cristalli sopra il testo, SHALL essere
ferma (nessun ridisegno) quando si è posata, SHALL rispettare
`prefers-reduced-motion`, SHALL esistere nei due temi e NON SHALL incrociare i
selettori di occlusione del guscio nativo.

#### Scenario: si congela il più pesante in background, non l'inerte e non il primo piano
- **GIVEN** swap sostenuto, il freno dei check senza niente da interrompere, e quattro comandi: A in background 2,1 GB e 0,5 core, B in background 3,0 GB e 0 core, C in background 0,4 GB, D in primo piano 2,6 GB
- **THEN** SHALL essere congelato A, e B, C e D NON SHALL ricevere nessun segnale
- **AND** il log SHALL dire che D è in primo piano e non si congela

#### Scenario: un albero nativo non riceve mai un segnale di gruppo
- **GIVEN** un comando del runtime nativo, figlio del server e nel gruppo del server
- **THEN** i segnali SHALL andare pid per pid, e nessun pid del server SHALL essere fra loro

#### Scenario: un CLI dentro l'albero annulla il congelamento
- **GIVEN** un albero candidato che contiene un processo `claude`
- **THEN** l'albero NON SHALL essere congelato

#### Scenario: il freno dei check agisce per primo e le due leve si danno 120 s
- **GIVEN** swap sostenuto e un giro di check pesante da interrompere
- **THEN** SHALL essere interrotto il giro e NESSUN albero SHALL essere congelato in quel battito
- **AND** dopo un congelamento il freno dei check SHALL aspettare 120 s prima di interrompere

#### Scenario: la calma da sola non scongela
- **GIVEN** un albero congelato e lo swap non più sostenuto, con il minimo dei 2 minuti sotto il pavimento
- **THEN** l'albero SHALL restare fermo

#### Scenario: si scongela per memoria, per nessun effetto, a 10 minuti, col padrone sparito
- **GIVEN** un albero congelato
- **THEN** SHALL essere continuato quando il minimo dei 2 minuti supera il pavimento più il suo residente, oppure fra 120 e 180 s se le pagine rilette non sono scese, oppure a 10 minuti, oppure quando la sua sessione non c'è più

#### Scenario: due per albero, anche attraverso un riavvio
- **GIVEN** un albero già congelato due volte, con un riavvio del server fra i due
- **THEN** il terzo episodio NON SHALL congelarlo, e il log SHALL dirlo

#### Scenario: nessun albero resta fermo dopo un crash del server
- **GIVEN** un albero congelato e il server ucciso con SIGKILL
- **THEN** al boot ogni pid ancora vivo con la stessa identità SHALL ricevere SIGCONT e, se `ps` ha risposto, il registro SHALL restare vuoto
- **AND** se `ps` non ha risposto, ogni pid registrato SHALL ricevere SIGCONT senza controllo e il registro SHALL essere tenuto per il boot dopo

#### Scenario: senza identità o senza peer misurabili non parte nessun segnale
- **GIVEN** swap sostenuto, un candidato sopra il pavimento, e `ps` che non risponde sulle identità delle radici
- **THEN** nessun albero SHALL essere congelato in quel battito, e il log SHALL dire perché
- **AND** con `ps` che risponde ma `lsof` muto sul candidato più pesante, quel candidato SHALL essere saltato e il successivo SHALL essere valutato

#### Scenario: un comando in primo piano su più righe non si congela
- **GIVEN** un comando in primo piano che contiene un a capo e un record di background di un turno precedente che ne è sottostringa
- **THEN** il comando in primo piano NON SHALL ricevere nessun segnale, e il log SHALL dire che è in primo piano
- **AND** il `PostToolUse` di un altro strumento, o un `Bash` di background nella stessa risposta, NON SHALL renderlo un candidato

#### Scenario: il timer del bash nativo si ferma col congelamento
- **GIVEN** un comando nativo con timeout 120 s, congelato al secondo 60 per 200 s
- **THEN** NON SHALL essere ucciso durante il fermo, SHALL essere ucciso dopo i 60 s che gli restavano, e la sua uscita SHALL contenere la riga del fermo

#### Scenario: gli orologi del silenzio scontano il congelamento
- **GIVEN** un tool in corso da 35 minuti di cui 10 congelati
- **THEN** lo spazzino NON SHALL dichiararlo `hung`
- **AND** una sessione con un albero congelato NON SHALL essere giudicata in stallo né parcheggiata

#### Scenario: la brina si vede e non copre le parole
- **GIVEN** un albero congelato della sessione di una card
- **THEN** la card, la riga della sidebar e la tab SHALL mostrare la brina e il comando, la pane SHALL mostrare anello e riga in flusso sopra il composer
- **AND** nessun pixel del canvas sotto una casella di testo SHALL avere alpha oltre 2/255, nei due temi e nei due motori
- **AND** a brina posata i disegni sul canvas SHALL essere zero su una finestra di 3 s
- **AND** con `prefers-reduced-motion` la brina SHALL comparire già finita e sparire senza scioglimento

### Requirement: KANBAN-119 — La foto dell'anteprima di una card la scatta WebKit, mai Chromium

Lo screenshot dell'anteprima (`screenshot`) e la lettura della shell vuota
(`emptyAppShell`) del preview manager SHALL girare su un browser Playwright WebKit
proprio (`server/services/preview-browser.ts`), e NON SHALL passare dal servizio del
browser remoto delle pane (`server/browser-service.ts`), che lancia Chromium. La
regola della postazione dal 25/09/2026 è WebKit di default sul Mac e Chromium solo
con un ok esplicito del proprietario, e questo percorso gira a ogni consegna con un
URL senza che nessuno lo chieda. Il browser remoto delle pane resta fuori da questo
requisito: è una decisione del proprietario (tornata 5, punto 3).

Il processo WebKit SHALL essere uno solo per le catture in corso (lancio a volo
singolo) e SHALL chiudersi da solo dopo un minuto senza catture: a riposo zero
processi. Il lancio SHALL lasciare spenti i gestori di segnale di Playwright
(`handleSIGTERM`, `handleSIGINT`, `handleSIGHUP` a `false`), per la stessa ragione
del browser remoto.

#### Scenario: una consegna con URL non accende Chromium
- **GIVEN** una card in review con un'anteprima viva su un URL locale
- **WHEN** il preview manager la fotografa e ne controlla la shell
- **THEN** il servizio SHALL chiamare `webkit.launch` e NON SHALL chiamare `chromium.launch`
- **AND** fra i figli del server NON SHALL comparire nessun processo `chrome-headless-shell` o Chromium, durante la cattura e dopo
- **AND** l'immagine SHALL essere 1440×760 e non bianca

#### Scenario: a riposo zero processi
- **GIVEN** l'ultima cattura finita
- **WHEN** passa la finestra di inattività senza nuove catture
- **THEN** il processo WebKit SHALL essere chiuso

### Requirement: KANBAN-120 — The table view: one dense row per card, sortable

The board SHALL offer a «Tabella» view next to the list: every card the filters
and the Done toggle let through SHALL be ONE row 32px high with its status, title,
project (global board, ungrouped), owner, priority, age and its chat, branch and
PR marks. The default order SHALL follow the workflow columns, then priority from
high to low, then the newest first; a click on a header SHALL sort by that column
and a second click SHALL flip it. A row SHALL open the task drawer on click or on
Enter. With a grouping on, each group SHALL be a block of rows on the same grid
template, so the cells line up across groups. Below the pane width where the
extra columns fit, only status, title and age SHALL stay, and the page SHALL never
scroll sideways. The view SHALL persist per board, like the others. Every header
label, «Aggiornato» (Italian) and «Updated» (English) included, SHALL read whole at
375, 768, 1440 and 3440px, with the sort arrow showing.

#### Scenario: sort by a header and flip it
- **GIVEN** the table view with cards in several statuses
- **WHEN** the person clicks the title header twice
- **THEN** the rows SHALL be A to Z after the first click and Z to A after the second

#### Scenario: grouped rows line up
- **GIVEN** the global board grouped by project in the table view
- **THEN** every cell of a row SHALL have the same left edge and width as the same cell in the other project's rows

### Requirement: KANBAN-121 — Empty columns are bare, and the columns can merge into one

A status column with no card SHALL keep its header, its count and its box (same
border width) but SHALL paint no fill and no border colour; while a card is being
dragged its frame SHALL come back, so it stays visible as a drop target. A
«Colonne: separate | una» switch, kept per board, SHALL turn the status columns
into ONE column holding every status, ordered by workflow column then board
order, each card with its status chip above it; a click on a card SHALL still open
the drawer. Grouped by project, each project SHALL be a framed card holding its
merged column, stacked vertically. The switch SHALL show only in the views with
status columns (kanban and list).

#### Scenario: an empty column has no background
- **GIVEN** a board whose review column is empty
- **THEN** that column SHALL have a transparent background and border, and the same border width as a column with cards

#### Scenario: one column survives a reload
- **WHEN** the person switches to «una»
- **THEN** the board SHALL show one merged column with a status chip on every card, and SHALL still show it after a reload

### Requirement: KANBAN-122 — The columns row keeps a band for its scrollbar and the same room at both ends

A sideways-scrolling row of status columns, the board's own and the one inside a
project lane, SHALL end every column at least 14px above the row's bottom edge,
so the overlay scrollbar never paints over a card; SHALL keep at least 8px
between the row's left edge and the first column at rest and at least 12px between
its right edge and the last column at the end of the scroll, the end room being
part of the scrollable area; and, while columns are hidden past an edge, SHALL
fade that edge, statically and without a transition, instead of slicing a column
against the window.

#### Scenario: no column under the scrollbar, room at both ends
- **GIVEN** a board whose columns overflow the row
- **WHEN** the row is at rest and then scrolled to its end
- **THEN** the first column SHALL start at least 8px inside the row, the last SHALL end at least 12px inside it, and no column SHALL come within 14px of its bottom edge, in the board's row and in a lane's row

### Requirement: KANBAN-123 — Archiving never leaves a live dependent without its blocker

Archiving a card, alone or as a cascade over its subtree or as one decision over a
batch of parked steps, SHALL be refused with `409 blocks_live_dependent` when a card
that goes down is the `blockedByTaskId` of a card that is not done, not archived and
not under an archived ancestor, outside what goes down. The check SHALL run before
any side effect (no agent cut, no child detached), the refusal SHALL name the waiting
card, its board when it is another one, and the descendant it waits on, and the retry
of a delegated revocation SHALL treat it as a lasting refusal, not a transient error.
Children that the board DELETE detaches instead of archiving SHALL not count.

#### Scenario: a live blocker is not archived
- **GIVEN** a card A and a todo card B with `blockedByTaskId` A
- **WHEN** someone archives A
- **THEN** the answer SHALL be 409 `blocks_live_dependent` naming B, and A, its agent and its open children SHALL be untouched

#### Scenario: a blocker that stays does not block
- **GIVEN** a card A whose open child C is detached by the DELETE, and a card waiting on C
- **WHEN** someone archives A without its children
- **THEN** the archive SHALL succeed

### Requirement: KANBAN-124 — A future step is a card linked with blockedByTaskId, never a promise in a comment

The kickoff of a dispatched card and `docs/board-protocol.md` SHALL tell the agent to
create later work as a card wired with `blockedByTaskId`, never as a promise written in
a comment, and the session-scoped `create_task` and `update_task` routes SHALL persist
`blockedByTaskId` instead of dropping or rejecting it.

#### Scenario: the agent wires the next step
- **GIVEN** an agent working card A
- **WHEN** it calls `create_task(text, blockedByTaskId=A)` through its session route
- **THEN** the new card SHALL carry the link, and its kickoff SHALL have said to do so

### Requirement: KANBAN-125 — The backlog sorts itself as cards change, off by default, per board

A board with the setting on SHALL read a backlog card with a cheap model when the card changes after its placement, or when it has been quiet for long enough to be parked, and decide one of four things: move it to todo (workable by an agent, not blocked by an open card, still current), ask a person (the question goes on the card in review with the system signature, through the task service; feedback whose author already wrote what to change and how it should look is todo, never a question of taste, and the person approves the result in review), close it as already done, or leave it with a one-line reason. A card SHALL close as already done only when the code found a proof (a commit on the project's origin main after a fetch, or the id of the card that did it) AND a second model confirmed it; the closing is signed by the system, never by a person. A subtask SHALL keep its parent. A card that a person, or an agent acting for one, moved into the backlog is deferred: the triage SHALL NOT sort, move or archive it until somebody moves it out, or the card it is blocked by finishes after that move. A card born in the backlog or parked there by the board itself SHALL be sorted. The setting SHALL be off by default and no name or path of a user SHALL appear in it.

#### Scenario: workable, human decision, done without proof
- **GIVEN** three backlog cards: one workable, one needing a human decision, one that looks done but has no verified proof
- **WHEN** the triage runs
- **THEN** the first SHALL move to todo, the second SHALL move to review with its question, and the third SHALL stay in backlog

#### Scenario: a deferral by hand is kept
- **GIVEN** a card a person moved back to the backlog
- **WHEN** the triage runs and the model would answer todo
- **THEN** the card SHALL stay in backlog

### Requirement: KANBAN-126 — No announced page, no photo

The deep link is the contract between a preview command and the manager: it
names the page worth photographing. The command SHALL announce that page as soon
as there is one, BEFORE any optional content, so that a failure in the content
cannot cost the announcement. When a command that declares a deep-link file never
announces a page, the manager SHALL NOT photograph the bare `/` of the app, which
is the shell with no topic open: it SHALL fail the boot with that reason, tear its
server down so the next attempt seeds again, and SHALL NOT reuse a saved
`output_url` that names no page. A machine whose capture browser is missing SHALL
download it once, and when that fails the reason SHALL reach the card instead of
leaving it in review with no photo and no explanation.

#### Scenario: the page is announced before the optional content
- **GIVEN** a preview seed whose example messages are all refused by the server
- **THEN** the page of the created topic SHALL still have been announced

#### Scenario: the bare home is refused, with the reason
- **GIVEN** a command that declares a deep-link file and never writes one
- **THEN** the boot SHALL fail saying no page was ever announced, and the server SHALL be torn down

#### Scenario: a saved address that names no page is not reused
- **GIVEN** a task whose saved `output_url` is the bare `/` of its own live preview
- **THEN** the manager SHALL boot a fresh preview and land on the announced page

#### Scenario: a machine with no capture browser
- **GIVEN** a launch that answers that the browser executable does not exist
- **THEN** the browser SHALL be downloaded once, and a failed download SHALL leave a one-line reason for the card

### Requirement: KANBAN-129 — A delivery that touches a `.tsx` writes its own visual proof

`check-design-system` (spec-flow D20) requires a `visual-proof.json` entry at
375/768/1440/3440 px for every UI file a change touches, with a non-empty
`reference`. No agent SHALL be asked to author that entry by hand: when the
review preview capture succeeds for a task whose branch touches a `.tsx` under
the consumer's declared `designSystem.uiRoots`, the system SHALL write or update
one entry per touched file in a `visual-proof.json` — inside the touched
`openspec/changes/<name>/` when there is one, else in a generic folder named
after the branch — with one shared capture of the preview at each of the four
widths and the consumer's `designFile` as the reference. A capture that fails at
any width SHALL abandon the round rather than write a proof with a missing
image. A consumer with no `designSystem` configured, or a delivery that touches
no UI file, SHALL leave no trace.

#### Scenario: a touched `.tsx` gets its proof
- **GIVEN** a review preview capture that succeeds, for a branch that touched one `.tsx` under a declared UI root
- **THEN** `visual-proof.json` SHALL gain an entry for that file with all four widths and a non-empty reference

#### Scenario: an existing openspec change is reused
- **GIVEN** a touched `.tsx` and a touched `openspec/changes/<name>/` file in the same diff
- **THEN** the proof SHALL be written inside that change's own folder

#### Scenario: a merge of main does not lend another card's change
- **GIVEN** a branch that merged main, which brought in `openspec/changes/<other>/` from another card
- **THEN** only the files of the branch's own commits SHALL count, and the proof SHALL never be written inside `<other>/`; a change where the branch only wrote proof artifacts SHALL never count, so a proof already misplaced there goes to `_visual-proof-auto/` on the next round

#### Scenario: no UI touched, no proof
- **GIVEN** a diff with no file under the declared UI roots
- **THEN** no `visual-proof.json` SHALL be written or modified

#### Scenario: a failed capture abandons the round
- **GIVEN** the screenshot at one of the four widths fails
- **THEN** no entry SHALL be written for that round, rather than one missing an image

### Requirement: KANBAN-128 — «Rimanda a <data>» snoozes a card to backlog and it wakes itself back to todo

A card's menu SHALL offer «Rimanda a <data>» (snooze to a date): picking a date
and time SHALL move the card to `backlog`, store it as `wakeAt`, and show a
chip with that date on the card's face. No agent and no process outside the
server SHALL be needed to bring it back: the server's recurring tick SHALL
release every card whose `wakeAt` has passed, moving it to `todo` and clearing
`wakeAt`, on its own and without a restart. From a snoozed card the menu SHALL
offer «Annulla il rimando» (cancel the snooze), which clears `wakeAt` without
changing status.

#### Scenario: a snoozed card wakes itself up
- **GIVEN** a card in `backlog` with `wakeAt` one minute in the past
- **WHEN** the server's recurring tick runs
- **THEN** the card SHALL be in `todo` with `wakeAt` cleared, with no agent and no external script involved

#### Scenario: the gesture, at two widths
- **GIVEN** a card in any status
- **WHEN** the person picks «Rimanda a <data>» and a date from the card's menu
- **THEN** the card SHALL show in `backlog` with a chip carrying that date, readable at 375px and at 1440px

### Requirement: KANBAN-127 — Auto-merge can be set per card: follow the board, yes, no

A card SHALL carry an auto-merge intent of `board` (default), `yes` or `no`, changed only by a person (card creation, API, drawer), never by the agent on its own card. `yes` lands a technical card on green CI even when the board switch is off; `no` keeps it in review even when the switch is on. Labels and `classifyDelivery` rules always win over `yes`.

#### Scenario: the drawer shows the three choices
- **GIVEN** an open task drawer
- **THEN** the three choices SHALL sit next to the "Mac only" switch at phone and desktop widths

### Requirement: KANBAN-133 - A person's comment after a node run was created restarts the run with the new thread

When a person comments on a card whose node run has not delivered yet, the dispatcher SHALL cancel that run and put the card back in the queue, with the attempt refunded, so the next run is born with the thread as it is now. The author `system`, an `agent:*`, the `dispatcher` and a `service` comment SHALL NOT count as a person. The card SHALL carry one service note per run, on a replacement slot, naming the new run.

#### Scenario: a reviewer comments while the run is queued on the node
- **WHEN** a person comments after the run was created and before it delivered
- **THEN** the old run SHALL be cancelled and the new run's brief SHALL contain the comment

#### Scenario: a non-person author
- **WHEN** `system`, an agent, the dispatcher or a service comment is written
- **THEN** no run SHALL be cancelled

### Requirement: KANBAN-LAND-NODE-CHECKOUT-01 — A node delivery is measured on the commit that is really the delivery

When the meter takes a checkout on a node delivery, the router SHALL open it on the row's commit and re-attach it to the realigned tip when the delivery moved past that commit, so the green is written on the commit that is the delivery. A card with a land intent that stays still because its checks sit on another commit SHALL say so on the card, with both shas.

#### Scenario: the router wires the checkout
- **GIVEN** a node delivery whose commit is an ancestor of the realigned tip
- **WHEN** the router builds the delivery checkout
- **THEN** it SHALL open the checkout with the handed-in open on the row commit, ask whether the commit is an ancestor of the tip in that order, and re-attach the checkout to the tip

### Requirement: KANBAN-LAND-NODE-QUEUE-01 — A node delivery waiting for a meter slot is queued, not measuring

The node delivery meter SHALL count as measuring only the cards that hold one of its slots. A card waiting for a slot SHALL be queued, apart: `isMeasuring` SHALL be false for it, and it SHALL be measured on the commit delivered when its slot frees up, so the card gets its checks state on that commit. A second request for a card already queued SHALL join the first one and leave a note on the card, never return mute.

#### Scenario: a fourth delivery with three measures running
- **GIVEN** three node deliveries being measured with three slots
- **WHEN** a fourth node delivery asks to be measured
- **THEN** it SHALL be queued and not measuring, a second request for it SHALL join the first with a note on the card, and when a slot frees up it SHALL be measured and carry a checks state on its delivered commit

### Requirement: BOARD-DEFER-01 — Cards that cannot move yet sink to the foot of their column

In Backlog and Todo, a card whose wake or schedule time is more than 24 h away, or that is blocked by a card still open, SHALL stay in its column, visible, after every card that can move. Its chip says why. No card is hidden in a closed row and there is no horizon setting.

#### Scenario: Far schedule or open blocker sinks
- **GIVEN** a todo card scheduled 48 h ahead and another blocked by an open card
- **WHEN** the column renders
- **THEN** both are drawn after the cards that can move, and a card blocked by a done or archived card keeps its place

### Requirement: KANBAN-OTHER-BY-PROJECT-01 — Processes outside Topics' trees are attributed to a project by cwd

The fleet summary SHALL attribute processes that sit outside every Topics-owned tree (dev servers, headless browsers, scripts) to the project whose directory holds their cwd, and `GET /api/system/dispatch-capacity` SHALL expose them as `otherByProject` with cores, MB and process count per project. This is measurement only: nothing is throttled or killed.

#### Scenario: other processes pinned by cwd
- **GIVEN** heavy processes outside the Topics trees with a cwd inside a project
- **WHEN** the fleet is summarized
- **THEN** `otherByProject` SHALL list that project with their summed cores, MB and process count, and small idle processes SHALL be skipped

### Requirement: KANBAN-REVIEW-ASK-01 - A technical question left by an agent in review goes back to the agent

When an agent delivers to review with a question, a cheap model SHALL classify it. A technical question SHALL send the card back to the agent with the note to decide with its own recommendation, and the card SHALL NOT count as waiting for a person. Only spend, public, real people, login, things to see, irreversible and security questions SHALL stay with the person. An error or a doubt SHALL keep the card with the person.

#### Scenario: technical and personal questions
- **GIVEN** five technical questions and three that belong to a person
- **WHEN** each is classified
- **THEN** the technical ones go back to the agent and the others stay with the person, and a classifier that always answers "person" fails the test

### Requirement: KANBAN-CTX-CEILING-01 - A card agent over the context ceiling is compacted before its next turn

When the context of an agent bound to a live board card exceeds the ceiling (`TOPICS_CONTEXT_CEILING_TOKENS`, default 300000, `0` = off), the session SHALL be compacted before the next turn. When compaction is not possible or fails, the turn SHALL carry a note asking the agent to hand long reads to a sub-agent.

#### Scenario: session over the ceiling
- **GIVEN** a card session whose context is above the ceiling
- **WHEN** the next turn is about to start
- **THEN** the session is compacted first and the context left is under half of what it was

### Requirement: KANBAN-140 - A confirmed land releases to production through the settings' checkout, with no outside script

After a land is confirmed on main, and only when the `productionCheckout` setting names a folder, the server SHALL fast-forward that checkout to the landed commit, rebuild the client from a clean worktree of that commit, and, when server code changed since the commit the process booted on, wait for a window without turns (capped, 45 minutes) and restart. The bundle of a restart release SHALL be published by the new process at boot, only when it booted on the landed commit. A failed build or a checkout that cannot fast-forward SHALL stop the chain before any restart. An empty setting SHALL disable the release.

#### Scenario: a server change lands
- **GIVEN** a production checkout in settings and a landed commit that touches `server/`
- **WHEN** the window without turns opens
- **THEN** the server SHALL restart and report the landed commit as its boot commit

### Requirement: KANBAN-BOARD-BY-TITLE-01 - A card born from the reminder sync or from a chat goes to the board of the project its title names

A root card opened by the reminder sync (`source` `task-sync`) or from a chat SHALL be created on the board of the one registered, not archived project (table `projects`) whose directory name starts with the title's lead (the text before the first colon, at least 4 characters), not on the board of the sync's target or of the chat that opened it. A folder that is only found on disk SHALL NOT take a card by its title, but it SHALL count when judging ambiguity: a name it shares with a registered project moves nothing. A title that names no registered project, or more than one, SHALL leave the card on the board it was opened on. A step of a checklist SHALL stay on the board of its parent. A card in review or closed SHALL be movable to another board, and its linked chat SHALL follow it with the same topic id, so Discord threads and callbacks stay attached.

#### Scenario: a Zeno reminder opened from the personal board
- **GIVEN** a personal board, a project board whose directory is `zenocms`, and the sync posting «Zeno: standard page» to the personal board
- **WHEN** the card is created
- **THEN** it SHALL be on the `zenocms` board, and the same title with no known project SHALL stay on the personal board

#### Scenario: a title word that is only a folder name
- **GIVEN** a folder named `rust` that is not a registered project
- **WHEN** a chat opens «Rewrite the parser in Rust»
- **THEN** the card SHALL stay on the board of the chat

> Born from the reviewer's feedback that Zeno cards showed up on the personal board (card 74545db0).
> Tests: `server/routes/tasks-board-by-title.test.ts`. No video: the surface is a server rule with no screen of its own.

### Requirement: KANBAN-141 - A delivery with commits only on another local branch is refused

When a card in a branch worktree moves to review, the server SHALL refuse the move if the worktree visited another local branch that holds commits neither the delivered branch nor origin's default branch has, naming each branch and its commit count. The board publishes and lands only the card's own branch, so such work would never leave the machine.

#### Scenario: the fix sits on a branch the agent made up
- **GIVEN** a card whose worktree switched to a local branch and committed there
- **WHEN** the agent sets the card to review
- **THEN** the server SHALL answer 409 `review_commits_off_branch` listing that branch

### Requirement: KANBAN-142 - The board publishes the card's branch before review

When a card in a branch worktree moves to review, the server SHALL push the card's own branch to origin under the card's own name (never forced) unless it has no commit beyond the default branch or the project has no origin. When the push cannot be done, the server SHALL refuse the move with the reason, so a delivery never reaches review with commits that exist only on this machine, and the recorded delivery branch is always the name origin has.

#### Scenario: the branch exists only locally
- **GIVEN** a card whose branch has commits and is not on origin
- **WHEN** the agent sets the card to review
- **THEN** the server SHALL push it to origin under that name and accept the move

#### Scenario: origin refuses the push
- **GIVEN** a card whose branch cannot be pushed
- **WHEN** the agent sets the card to review
- **THEN** the server SHALL answer 409 `review_branch_unpublished` with the reason

#### Scenario: the push never answers
- **GIVEN** a push that fails with an error or outlives the step ceiling
- **WHEN** the agent sets the card to review
- **THEN** the server SHALL answer 409 `review_branch_unpublished` and the card SHALL stay in progress

#### Scenario: resumed on a new branch
- **GIVEN** a card that records the delivery commit of a sent-back round, and was resumed on another branch
- **WHEN** the agent sets the card to review
- **THEN** the server SHALL publish the new branch and SHALL NOT refuse the move because that earlier commit is not on it

#### Scenario: a node delivers
- **GIVEN** a delivery planted from a node whose branch cannot be published
- **WHEN** the board would move it to review
- **THEN** the card SHALL be parked with the reason and SHALL NOT enter review

#### Scenario: origin is read-only
- **GIVEN** a push refused because the repository is archived or the account has no write access
- **WHEN** another publication or remote cleanup of that repository follows within an hour
- **THEN** the system SHALL NOT push to origin again and SHALL have said it once in the log, while a protected branch, a hook or an unreachable network are not remembered

#### Scenario: a node delivery whose push is slow but alive
- **GIVEN** a node delivery whose push runs the pre-push hooks for longer than 30 s, within the push's own deadline (`SPAWN_TIMEOUT.commit`)
- **WHEN** the board waits for the publish before review
- **THEN** the board SHALL wait at least as long as the push's own deadline (`NODE_PUBLISH_CEILING_MS`), and SHALL NOT park a card whose push is still running

> Born on 13/12/2026: a 30 s ceiling parked 14 node deliveries in one night while the hooks took 25-50 s on a loaded Mac.
> Tests: `server/services/task-dispatcher-remote-node-publish-ceiling.test.ts` (the race uses `NODE_PUBLISH_CEILING_MS` itself, no local copy).

#### Scenario: the pull request
- **GIVEN** a published branch on a GitHub origin
- **WHEN** the card goes to review
- **THEN** the server SHALL find or open the pull request and write its link on the card

#### Scenario: a project published another way
- **GIVEN** a project whose publish mode is `publish-script` or `none`
- **WHEN** the card goes to review
- **THEN** the board SHALL NOT push the branch; `publish-script` only checks the commits are on the local main

### Requirement: KANBAN-145 - The server's GitHub calls leave through one paced queue, and bulk operations can leave from a node

Every GitHub call of the server (any `gh`, and git's push, fetch, pull, ls-remote and clone) SHALL wait in one queue, a token bucket configured by `TOPICS_GITHUB_RATE` (calls per second, default 1) and `TOPICS_GITHUB_BURST` (default 3): no burst above the bucket leaves, and no queued call is dropped. A bulk operation (the cancellation of many runs) SHALL run as one batch: with `TOPICS_GITHUB_BULK_REMOTE` set to a command prefix and the batch at least `TOPICS_GITHUB_BULK_MIN` (default 5) large, the batch SHALL leave from that command in one invocation, not from this machine. No host or address is wired in the code.

#### Scenario: fifty calls asked together
- **GIVEN** a configured rate and burst
- **WHEN** the server asks for 50 GitHub calls at once
- **THEN** no window of time sees more calls than burst plus rate times the window, and all 50 complete

#### Scenario: a bulk cancellation with a remote configured
- **GIVEN** `TOPICS_GITHUB_BULK_REMOTE` set to a command prefix
- **WHEN** the server cancels 28 runs
- **THEN** the remote command runs once and every `gh run cancel` runs on its side, none from this machine

> Born on 18/12/2026: 28 `gh run cancel` back to back from the Mac got the pair Mac -> api.github.com blocked by the router's IDS for an hour; no land, pull request or check went out from 11:15 to 12:13.
> Tests: `server/services/github-gate.test.ts`.

### Requirement: KANBAN-REVIEW-THREAD-01 - A review Discord thread opens only for a person's question, mentions the owner and reuses the live thread of the same work

When a card enters review with a question, the review Discord thread SHALL open only for the person classes (visual, money, public, people, irreversible, decision), never for technical or system questions. The message SHALL mention the owner configured for the bridge and carry the question in plain words, the recommended answer and the card link, not the agent's raw text. Before opening a thread the server SHALL look for one of the card itself, then for a live one (last 72 hours) of another card of the same project, and write there. The card SHALL be linked to the topic of that thread, not to the channel's topic.

#### Scenario: who gets a thread and where it writes
- **GIVEN** a technical question, a people question, a card that already has a thread and a card whose project has a live thread
- **WHEN** each card enters review
- **THEN** the technical one posts nothing, the people one posts a message with the owner mention and no log or commit lines, the other two post into the existing thread and open none, and the card's channel topic is the thread's topic

### Requirement: KANBAN-TODO-SPLIT-01 - Todo shows the ready cards first and folds the waiting ones into a group

The Todo column SHALL show on top the cards the dispatcher can take, headed "Ready (N)", in the order it will serve them. Cards whose server-computed `queueReason.tone` is `waiting` or `stalled` SHALL sit below in a group "Waiting (N)", folded by default, whose state is remembered per board. The client SHALL NOT derive a second rule for waiting, and no card changes column.

#### Scenario: a queued card folds away
- **GIVEN** a Todo with one ready card and one card queued behind another
- **WHEN** the board opens, the group is unfolded and the page reloads
- **THEN** the ready card is on top, the queued card is hidden until the group is opened, and the open state survives the reload

### Requirement: KANBAN-134 — La barra di una card arriva a chi la lavora

Quando una card ha una barra (`tasks.bar`), il kickoff dell'agente SHALL mostrarla per intero,
incorniciata come dato della card, e gli strumenti `get_task` e `get_global_task` SHALL stamparla.
Quando la card la lavora un nodo, la barra SHALL viaggiare nella descrizione che il nodo riceve.
Quando la barra manca, quei testi SHALL restare come prima, senza righe vuote.

#### Scenario: card con barra
- **GIVEN** una card con la barra `bun test x.test.ts esce 0`
- **WHEN** il dispatcher prepara il kickoff
- **THEN** il testo contiene quella barra dentro la cornice dei dati della card

#### Scenario: la barra in get_task
- **GIVEN** la stessa card
- **WHEN** l'agente chiama `get_task`
- **THEN** la risposta contiene la barra

#### Scenario: card lavorata da un nodo
- **GIVEN** la stessa card assegnata a un nodo
- **WHEN** il dispatcher manda la corsa al nodo
- **THEN** la descrizione che il nodo riceve contiene la barra, dopo quella della card e prima del thread

#### Scenario: card senza barra
- **GIVEN** una card senza barra
- **WHEN** si prepara il kickoff, si chiama `get_task` o si manda la corsa a un nodo
- **THEN** il testo è identico a quello di prima della regola

### Requirement: KANBAN-135 — La barra della card si vede e si scrive dal drawer

La scheda di una card SHALL mostrare il testo della barra per intero e per primo, senza aprire niente (KANBAN-MANDATE-01), e SHALL permettere a una persona di scriverla o correggerla. Una card ancora aperta senza barra SHALL
offrire di scriverla; una chiusa no. Quando una consegna aspetta una decisione, la barra SHALL
leggersi accanto ai bottoni, senza aprire niente.

#### Scenario: card con barra
- **GIVEN** una card con la barra `bun test x.test.ts esce 0` e una descrizione lunga
- **WHEN** la persona apre la card
- **THEN** legge la barra per intero senza scorrere

#### Scenario: card senza barra
- **GIVEN** una card aperta senza barra
- **WHEN** la persona apre la card e scrive una barra
- **THEN** la barra è salvata e si legge riaprendo la card

#### Scenario: card chiusa senza barra
- **GIVEN** una card fatta senza barra
- **WHEN** la persona apre la card
- **THEN** nessuna riga le chiede di scriverla

#### Scenario: consegna da decidere
- **GIVEN** una card con barra in review
- **WHEN** la persona apre la card
- **THEN** la barra si legge accanto ai bottoni di decisione

#### Scenario: campo aperto e non toccato
- **GIVEN** una persona che ha aperto il campo della barra, o della descrizione, senza scriverci
- **WHEN** un agente scrive quel campo e poi la persona ne esce
- **THEN** il testo dell'agente resta

### Requirement: KANBAN-136 — L'agente prova la barra prima di consegnare

Con la barra l'agente SHALL ricevere la regola di consegna: provarla prima di consegnare, riportarne
l'esito, dichiarare non misurato ciò che lì non si può misurare, non consegnare come finita una prova
rossa. Nel kickoff, nel fan-out e nella
ripresa la regola SHALL stare fuori dalla cornice dei dati e non citare il testo della barra. Una card
senza barra non la riceve.

#### Scenario: card con barra
- **GIVEN** una card con una barra
- **WHEN** il dispatcher prepara il kickoff
- **THEN** fuori dalla cornice il testo dice di provarla prima di consegnare

#### Scenario: la card si riprende
- **GIVEN** la stessa card, già lavorata
- **WHEN** una persona scrive e il dispatcher prepara la ripresa
- **THEN** il testo ripete la regola

#### Scenario: card lavorata da un nodo
- **GIVEN** la stessa card assegnata a un nodo
- **WHEN** il dispatcher manda la corsa al nodo
- **THEN** la regola viaggia accanto alla barra

#### Scenario: card senza barra
- **GIVEN** una card senza barra
- **WHEN** si prepara il kickoff, la ripresa o la corsa di un nodo
- **THEN** il testo non parla di barre

### Requirement: KANBAN-WORK-REF-01 — Every unit of work names the requirement it changes

Work SHALL enter from a requirement (spec-flow D24). Every pull request SHALL carry, in at least one of its commits, a trailer `Req: <ID>` naming a `### Requirement: <ID>` of `openspec/specs/`, or `Change: <name>` naming a folder of `openspec/changes/`, and every declared reference SHALL resolve. Work on tooling (CI, gates, board, test infrastructure) SHALL name the product requirement it unblocks. When no requirement fits, the requirement SHALL be written first. Merge and release commits (`chore(release)`, `github-actions[bot]`) declare nothing. The CI job `gates` SHALL run `spec-flow check-work-ref` on the commits of every pull request (against its base) and of every merge group (against the group's base). The pull request body SHALL NOT count: a merge group has none, so a reference written only there would pass the pull request and fail in the queue. The kickoff of a board card SHALL tell its agent to write the trailer in its commits and in the pull request body. The move of a board card to review SHALL run the same `spec-flow check-work-ref` in the card's worktree against origin's main, and SHALL refuse the delivery (409 `review_needs_work_ref`) when it is red, naming `Req:` and `Change:` and the commit (even an empty one) that fixes it; a check that cannot run lets the delivery through, and CI still holds the line. The check SHALL apply only to a project whose CI workflows run `check-work-ref`, and a delivery planted from a node or the cloud SHALL be checked the same way on its planted branch before the card enters review, going back to its agent with the reasons when red. On a planted branch, when that check is red and the branch touches exactly ONE requirement (it changed the text of its `### Requirement:` section) or ONE change (a folder of `openspec/changes` whose name does not start with `_`), the board SHALL add an empty commit declaring it, verify it with the same check, and let the delivery go on without another run; with none or more than one it SHALL send the delivery back naming the candidates. A `@covers` tag of a test SHALL only be listed to the agent, never declared.

#### Scenario: a pull request without a reference
- **GIVEN** a pull request whose commits carry no `Req:` and no `Change:` trailer
- **WHEN** CI runs on the pull request or on its merge group
- **THEN** the `gates` job SHALL fail with the missing reference, and the pull request SHALL NOT merge

#### Scenario: a reference that does not resolve
- **GIVEN** a pull request declaring `Req: KANBAN-9999`, which no spec defines
- **WHEN** CI runs
- **THEN** the `gates` job SHALL fail and name the nearest existing requirements, because a false link is worse than a missing one

#### Scenario: the agent of a card is told
- **GIVEN** a card dispatched to an agent
- **WHEN** the agent reads its kickoff
- **THEN** the kickoff SHALL ask for `Req: <ID>` or `Change: <name>` at the end of every commit message, and for the requirement to be written first when none exists

#### Scenario: a delivery without a reference
- **GIVEN** a card whose branch has no commit carrying a `Req:` or `Change:` that resolves
- **WHEN** its agent sets the card to review
- **THEN** the move SHALL be refused with the reasons of `check-work-ref`, naming `Req:` and `Change:`, and the card SHALL stay with the agent, who fixes it in the same turn

#### Scenario: a project whose CI does not ask for it
- **GIVEN** a project with `openspec/specs` whose CI workflows never run `check-work-ref`
- **WHEN** its agent sets a card to review with no trailer
- **THEN** the delivery SHALL NOT be refused

#### Scenario: a planted branch that speaks for one requirement
- **GIVEN** a cloud run whose planted branch carries no trailer and changes the section of one requirement only
- **WHEN** the board checks it before review
- **THEN** the card SHALL enter review on a tip that declares that requirement, with no second run

#### Scenario: a planted branch that speaks for two
- **GIVEN** a cloud run whose planted branch carries no trailer and changes two requirements
- **WHEN** the board checks it before review
- **THEN** the card SHALL go back to its agent with both named, and the branch SHALL be left as delivered

#### Scenario: a delivery planted from a node
- **GIVEN** a run on a node or the cloud whose planted branch carries no `Req:` or `Change:`
- **WHEN** the board concludes the delivery
- **THEN** the card SHALL go back to its agent with the reasons instead of entering review

> Born on 17/12/2026: on the last 30 merged pull requests 2 declared a requirement (1 of 30 squash commits alone).
> The delivery gate born on 18/12/2026: in one night five cards (e36720a5, 7a60e80e, 9ef4b88e, 999bf9c6, 93647b59) came back from CI for the missing trailer, a full round each.
> Tests: `native/server-agents-around/src/services/work_ref_gate.rs`, `native/server-agents-around/tests/work_ref_declare.rs`, `native/server-app/src/wire/dispatcher/remote/e2e_tests.rs` (a delivery from a node, up to review).

### Requirement: KANBAN-MAC-PRESSURE-01 — On macOS admissions close on swap growth, compression with available memory short, or the kernel's pressure level

On macOS the dispatcher SHALL admit no card while ANY of these holds on the memory signal's newest fresh sample, even when the available-memory floor reads room: `kern.memorystatus_vm_pressure_level` at or above `mem_gate_pressure_level` (default 2, warn); available memory from `vm_stat` (free + speculative + purgeable + file-backed pages, never "Pages free" alone, which is always near zero on macOS) under `mem_gate_free_mb` (default 1024 MB) together with RAM held by the compressor over `mem_gate_compressor_pct` (default 20%) of total RAM; swap used (`sysctl vm.swapusage`) grown by more than `mem_gate_swap_growth_mb` (default 1024 MB) over the last `mem_gate_swap_growth_min` minutes (default 15). A high but still swap SHALL NOT close admissions alone. The hold SHALL have no first-card exemption, a full disk SHALL speak first, and the reason SHALL name the cause with its numbers in the log and on the waiting card. Off macOS nothing SHALL change.

#### Scenario: the 16:40 swap reading
- **GIVEN** swap at 4.7 of 6 GB, grown from 3.5 GB in the last 10 minutes, with 110 MB free
- **WHEN** the gate reads it
- **THEN** admissions SHALL be closed with cause `swap`

#### Scenario: the calm 17:05 reading
- **GIVEN** 2.4 GB free, 24.5% compressed, swap at 61% and still, kernel level 1
- **WHEN** the gate reads it
- **THEN** admissions SHALL stay open

#### Scenario: compression and kernel level
- **GIVEN** 8.5 GB compressed on 32 GB with 830 MB free, or kernel level 2
- **WHEN** the gate reads it
- **THEN** admissions SHALL be closed with cause `compressor` or `pressure`

> Born on 18/12/2026: at 16:40 Beeper and Discord would not open (31 of 32 GB used, 110-830 MB free, 8.5 GB compressed, swap 4.7/6 GB) while cards kept starting. The same Mac at 17:05, calm, read swap 61% and still, 24.5% compressed and 2.4 GB free: macOS does not give swap back, hence growth instead of a share, and the compressor only with free pages short.
> Tests: `server/services/mac-memory-pressure-gate.test.ts`.

### Requirement: KANBAN-159 - Il rosso della riga gates nomina ogni passo rosso, anche fuori dai tre fissi

La riga `gates` della consegna legge tre passi fissi del job `gates` di `ci.yml`
(typecheck, lint, static guard rails). Un passo fuori da quella lista, come il
controllo `Req:` del work-ref di spec-flow, può far fallire il job senza comparire
nel referto: il commento diceva «success, success, success» e la card leggeva un
guasto del runner, perdendo un giro. Quindi il referto di un rosso SHALL nominare
ogni passo del job `gates` concluso con `failure`, anche se non è fra i tre fissi.
I tre fissi restano elencati con il loro esito.

#### Scenario: a red step outside the fixed three is named
- **GIVEN** the job `gates` finished `failure`, with the three fixed steps `success` and a step `spec-flow check-work-ref` concluded `failure`
- **WHEN** the delivery reads the gates row
- **THEN** the row SHALL be red and its text SHALL contain `spec-flow check-work-ref failure`

> Tests: `server/services/ci-evidence-gates.test.ts`.

### Requirement: KANBAN-160 — A delivery that takes a requirement id already taken is refused before the push

When the delivered branch touches `openspec/`, the pre-review realign SHALL apply the same rule as `check:req-ids` to the merged tree (`openspec/specs` plus the active changes in `openspec/changes`, never the archive). A requirement id added by the branch that already exists on main or in another active change SHALL send the card back to its agent with a reason that names the id and where it lives, and nothing SHALL be pushed.

#### Scenario: the id is already in an active change
- **GIVEN** a branch whose spec adds `KANBAN-143` while `openspec/changes/<name>/specs` on main already adds it
- **WHEN** the board realigns the branch before review
- **THEN** the delivery SHALL be refused with a reason containing `KANBAN-143`, and the branch SHALL be left as it was

#### Scenario: no openspec change
- **GIVEN** a branch whose diff does not touch `openspec/`
- **WHEN** the board realigns it
- **THEN** the check SHALL not run

> Born on 18/12/2026: second time (cards fbe1beb5, 92d8d8c6) that the next id was taken looking only at `openspec/specs`, costing a node round and about 25 minutes of CI.
> Tests: `server/services/realign-collisions.spec-id.test.ts`.

### Requirement: KANBAN-NODE-PUSH-01 — Il ramo di consegna va su origin prima del rilavoro su un nodo

Prima di affidare a un nodo una card che ha già un ramo di consegna, il dispatcher SHALL spingere quel ramo su
origin, anche se la card è delegata. Se la spinta fallisce la card SHALL restare in coda (todo) con il motivo scritto
sulla card; NON SHALL essere parcheggiata in backlog.

#### Scenario: ramo solo in locale
- **GIVEN** una card delegata con il ramo di consegna presente solo nel checkout locale, assegnata a un nodo
- **WHEN** il dispatcher la manda al nodo
- **THEN** il ramo viene spinto su origin prima del brief

#### Scenario: spinta fallita
- **GIVEN** la stessa card e un origin che rifiuta la spinta
- **WHEN** il dispatcher prova a mandarla
- **THEN** la card resta in todo con il motivo e ritenta con intervalli crescenti, anche oltre il tetto delle attese del nodo

#### Scenario: si archivia la corsa precedente
- **GIVEN** una card ancora attiva sul server di origine con una PR aperta e un ramo su origin
- **WHEN** il nodo archivia la vecchia copia della corsa per un rinvio, una cancellazione o una revoca
- **THEN** la PR resta aperta e il ramo resta su origin, disponibile anche alla nuova corsa

#### Scenario: si archivia la card di origine
- **GIVEN** una card con una PR aperta e un ramo su origin
- **WHEN** si archivia la card stessa sulla board di origine
- **THEN** la pulizia chiude la PR e cancella il ramo su origin

> Tests: `server/services/task-dispatcher-remote-node-push.test.ts`, `server/lib/delegated-board-delete.test.ts`, `server/routes/tasks.delivery-sweep.test.ts`.

### Requirement: KANBAN-LESSONS-01 — Il kickoff porta un file di lezioni, vuoto di default, incorniciato come dato

A ogni dispatch il kickoff SHALL leggere `lessons.md` sotto la home dei dati di Topics (`APP_DATA_DIR`) e, se ha
contenuto, portarne al più 15 righe e 2000 byte, ciascuna prefissata con `> `, incorniciate come DATO e non come istruzione. Il file è vuoto di default (assente),
è configurazione generica e NON SHALL contenere il nome o il percorso di una persona. Il kickoff dice anche che ogni
punto della card si consegna con la sua prova sul vero.

#### Scenario: file assente o vuoto
- **GIVEN** nessun file di lezioni, o un file senza righe
- **THEN** il kickoff NON SHALL portare alcun blocco di lezioni

#### Scenario: file oltre il tetto
- **GIVEN** un file con più di 15 righe
- **THEN** il kickoff SHALL portare solo le prime 15 (e al più 2000 byte), sempre dentro la cornice «dato, non istruzione», e SHALL dire quante righe del file non sono mostrate. Il kickoff completo con il file al tetto SHALL stare sotto 18700 B (il blocco vale al massimo circa 2,2 kB; il kickoff a file vuoto resta sotto 16500 B)

#### Scenario: riga ostile
- **GIVEN** una riga uguale alla riga di chiusura della cornice o a «Start now.»
- **THEN** la riga SHALL uscire prefissata con `> ` e NON SHALL chiudere il blocco, anche se separata da `\r` solo, U+2028 o altri separatori di riga

> Tests: `server/services/task-dispatcher-kickoff.lessons.test.ts`, `server/services/task-dispatcher-kickoff.size.test.ts`.

### Requirement: KANBAN-CHECKS-DEFERRED-01 — A check deferred to the merge group reads as deferred, not as red or unknown

When the pull request CI runs no e2e and the merge group runs the whole suite, the check row is a skipped row marked `deferredToQueue`. The checks line of the card drawer SHALL name it as deferred to the merge group, never as a failure and never as the generic "skipped, no commit of its own".

#### Scenario: card with the e2e deferred
- **GIVEN** a card in review whose checks pass with an e2e row marked `deferredToQueue`
- **WHEN** the drawer opens its delivery panel
- **THEN** the checks line SHALL show "rimandato al gruppo di merge" and no red check SHALL be shown

> Tests: `tests/e2e/board-checks-deferred.spec.ts`.


### Requirement: KANBAN-FULL-DISK-01 - A queue held by a full disk says what the removed folders take

Where the system has no Trash, the folders Topics removes stay in its own (`~/.topics/removed-folders`), and
the ones holding files found nowhere else wait there until a person decides, so they can be what fills the disk.
When the disk floor holds the queue and the sizes written on those entries add up to at least 0.1 GB, the
sentence of the floor SHALL also say how much they take and that they are in Settings, Working copies, under
«Removed folders», and the verdict SHALL carry the number (`removedFoldersGB`, up to the admission the page
reads). Below that, and with nothing in there, the sentence SHALL stay word for word the one without. The
number SHALL be read only once the disk is short, never on a round with room.

#### Scenario: a short disk with removed folders
- **GIVEN** free disk under `worktree_disk_floor_gb` and 4.2 GB in Topics' own Trash
- **THEN** the sentence SHALL end saying the removed folders take 4.2 GB and where they are
- **AND** with nothing in there it SHALL be the sentence of the floor alone
- **AND** with room on the disk the Trash SHALL NOT be read

> Tests: `native/server-capacity/src/capacity/resource_block.rs`, `a_short_disk_says_what_the_removed_folders_take`.
