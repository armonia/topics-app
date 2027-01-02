## Purpose

Specifies behavioral scenarios for the chat messaging system including message lifecycle, rich content rendering, message actions, and input features.

## Background

Common preconditions shared across scenarios:
- The user is logged into Topics App at http://localhost:3333
- A topic exists and is selected in the sidebar
- The chat panel is visible with the message input ready

## Requirements

### Requirement: CHAT-01 — Message Lifecycle

The system SHALL support sending messages, receiving streamed responses, loading conversation history, and aborting in-progress streams.

#### Scenario: Send message and receive streamed response
- **GIVEN** the message input is visible in an active topic
- **WHEN** the user types a message and presses Enter
- **THEN** the user message appears in the message list
- **AND** an assistant response streams in progressively

#### Scenario: Load message history on topic switch
- **GIVEN** two topics exist with different message histories
- **WHEN** the user switches from one topic to another
- **THEN** the new topic's message history loads in the message list

#### Scenario: Abort streaming via stop button
- **GIVEN** a message is being streamed with a streaming indicator visible
- **WHEN** the user clicks the stop button
- **THEN** streaming stops immediately
- **AND** the partial response text remains visible
- **AND** the message input becomes re-enabled

#### Scenario: Auto-scroll to bottom on new message
- **GIVEN** the user is viewing the latest messages at the bottom of the list
- **WHEN** a new assistant response arrives
- **THEN** the message list auto-scrolls to show the new content

#### Scenario: No auto-scroll when reading history
- **GIVEN** the user has scrolled up to read older messages
- **WHEN** a new assistant response arrives
- **THEN** the message list does NOT auto-scroll
- **AND** the user stays at their current scroll position

#### Scenario: A finger dragging the transcript mid-stream is never fought on the phone
- **GIVEN** a phone (402x874, iPhone user agent) parked at the bottom of a chat while an answer streams
- **WHEN** the reader drags the transcript down with a finger while the answer keeps growing
- **THEN** the row under the finger moves only by what the finger moved, on every painted frame
- **AND** nothing moves once the finger lifts, while the answer keeps streaming below
- **AND** a reader who stays parked at the bottom keeps the bottom glued on every painted frame

#### Scenario: Scroll-to-bottom button appears when scrolled up
- **GIVEN** the message list contains enough messages to scroll
- **WHEN** the user scrolls up away from the bottom
- **THEN** a scroll-to-bottom button appears
- **AND** clicking it scrolls to the latest message

#### Scenario: Multiline input with Shift+Enter
- **GIVEN** the message input is focused
- **WHEN** the user presses Shift+Enter
- **THEN** a new line is inserted in the input
- **AND** the message is NOT submitted

#### Scenario: Submit message via keyboard shortcut
- **GIVEN** the message input contains text
- **WHEN** the user presses Ctrl+Enter
- **THEN** the message is submitted

#### Scenario: Empty message submission is blocked
- **GIVEN** the message input is empty
- **WHEN** the user presses Enter
- **THEN** no message is sent
- **AND** the input remains focused

### Requirement: CHAT-02 — Rich Content Rendering

The system SHALL render rich content types within messages including markdown, code blocks, diffs, sub-agent cards, plan mode views, and tool call results.

#### Scenario: Markdown text renders with formatting
- **GIVEN** an assistant message contains markdown syntax including bold, inline code, and lists
- **WHEN** the message is displayed in the message list
- **THEN** bold text appears with strong emphasis
- **AND** inline code appears with distinct styling
- **AND** lists render as properly formatted items

#### Scenario: Code blocks render with syntax highlighting
- **GIVEN** an assistant message contains a fenced code block with a language identifier
- **WHEN** the message is displayed in the message list
- **THEN** the code block renders in a distinct container
- **AND** the code content preserves whitespace and formatting

#### Scenario: Diff block shows file changes with apply and reject actions
- **GIVEN** an assistant message contains a search-and-replace diff for a file
- **WHEN** the message is displayed in the message list
- **THEN** a diff block renders showing the file path
- **AND** an Apply button is visible to accept the change
- **AND** a Reject button is visible to discard the change

#### Scenario: Diff block apply action applies the change
- **GIVEN** a diff block is displayed with pending status
- **WHEN** the user clicks the Apply button
- **THEN** the file change is applied to the source file
- **AND** the diff block shows an applied status indicator

#### Scenario: Diff block reject action discards the change
- **GIVEN** a diff block is displayed with pending status
- **WHEN** the user clicks the Reject button
- **THEN** the change is discarded without modifying the file
- **AND** the diff block shows a rejected status indicator

#### Scenario: Sub-agent spawn card shows agent name and status
- **GIVEN** an assistant message contains a sub-agent spawn marker
- **WHEN** the message is displayed in the message list
- **THEN** a spawn card renders showing the agent task label
- **AND** the card displays the agent's current status
- **AND** token usage information is shown

#### Scenario: Plan mode displays steps with execute and reject options
- **GIVEN** an assistant message contains a numbered implementation plan
- **WHEN** the message is displayed in the message list
- **THEN** a plan view renders showing the individual steps
- **AND** an Execute Plan button is visible
- **AND** a Reject button is visible

#### Scenario: Tool call card shows tool name and execution status
- **GIVEN** an assistant message includes a tool call invocation
- **WHEN** the message is displayed in the message list
- **THEN** a tool call card renders showing the tool name
- **AND** the card shows the execution status (success or error)

#### Scenario: Tool call card expands to show arguments and result
- **GIVEN** a tool call card is displayed in a message
- **WHEN** the user clicks on the tool call card
- **THEN** the card expands to show the tool arguments
- **AND** the tool result or output is displayed

#### Scenario: Tool call error renders with error styling
- **GIVEN** a tool call completed with an error
- **WHEN** the tool call card is displayed in the message list
- **THEN** the card shows an error status indicator
- **AND** expanding the card reveals the error message

#### Scenario: Image attachment renders as inline thumbnail
- **GIVEN** an assistant message includes an image attachment
- **WHEN** the message is displayed in the message list
- **THEN** the image renders as a visible thumbnail

#### Scenario: Image attachment opens lightbox on click
- **GIVEN** an image thumbnail is displayed in a message
- **WHEN** the user clicks on the image
- **THEN** a lightbox overlay opens showing the full-size image
- **AND** a close button is available to dismiss the lightbox

#### Scenario: File attachment renders as download link
- **GIVEN** an assistant message includes a non-image file attachment
- **WHEN** the message is displayed in the message list
- **THEN** a file attachment element renders showing the filename
- **AND** the element links to the file for download

### Requirement: CHAT-03 — Message Actions

The system SHALL provide message-level actions including pinning, branching, hover toolbar, and navigation controls.

#### Scenario: Hover toolbar appears on message hover
- **GIVEN** a message is displayed in the message list
- **WHEN** the user hovers over the message
- **THEN** a floating action toolbar appears with action buttons

#### Scenario: Copy message copies text to clipboard
- **GIVEN** the hover toolbar is visible on a message
- **WHEN** the user clicks the Copy button
- **THEN** the message text is copied to the clipboard
- **AND** the Copy button changes to a success indicator

#### Scenario: Pin message toggles pin status
- **GIVEN** the hover toolbar is visible on a message
- **WHEN** the user clicks the Pin button
- **THEN** the message is marked as pinned
- **AND** the Pin button changes to indicate pinned state

#### Scenario: Unpin message removes pin status
- **GIVEN** a message is currently pinned
- **WHEN** the user hovers over the message and clicks the Pin button
- **THEN** the message is unpinned
- **AND** the Pin button returns to its default state

#### Scenario: Pinned messages panel shows pinned messages
- **GIVEN** one or more messages are pinned in the current topic
- **WHEN** the chat panel renders
- **THEN** a pinned messages section appears above the message list
- **AND** each pinned message shows a preview of its content

> Note: Pinned messages panel component exists; functional status in current UI may be a gap.

#### Scenario: Reply to message creates threaded reply
- **GIVEN** the hover toolbar is visible on a message
- **WHEN** the user clicks the Reply button
- **THEN** the message input shows a reply indicator referencing the original message

#### Scenario: Edit message opens editing mode
- **GIVEN** a user message is displayed in the message list
- **WHEN** the user hovers over the message and clicks the Edit button
- **THEN** the message input switches to editing mode
- **AND** an "Editing message" indicator is visible
- **AND** the original message text appears in the input field

#### Scenario: Branch from edited message creates new conversation branch
- **GIVEN** a user message is in editing mode
- **WHEN** the user modifies the text and submits the edit
- **THEN** a new conversation branch is created with the edited content
- **AND** the assistant provides a new response for the edited message

#### Scenario: Navigate between branches with arrows
- **GIVEN** a message has multiple conversation branches
- **WHEN** the user views the branched message
- **THEN** previous and next branch navigation buttons appear
- **AND** a branch counter shows the current position (e.g., "2/3")
- **AND** clicking navigation buttons switches between branches

### Requirement: CHAT-04 — Input Features

The system SHALL provide input enhancements including @mentions, slash commands, file attachments, voice recording, and context display.

#### Scenario: Input toolbar displays all action buttons
- **GIVEN** the chat panel is active with a topic selected
- **WHEN** the message input area is visible
- **THEN** an Attach file button is visible
- **AND** a Toggle plan mode button is visible
- **AND** a Record voice button is visible
- **AND** a Tools button is visible
- **AND** a Send message button is visible

#### Scenario: @mention shows autocomplete dropdown
- **GIVEN** the topic has a linked project folder
- **WHEN** the user types @ in the message input
- **THEN** a mention autocomplete menu appears with file suggestions

#### Scenario: @mention selects file and adds context
- **GIVEN** the mention autocomplete menu is open with file suggestions
- **WHEN** the user selects a file from the dropdown
- **THEN** the selected file is added as context for the message

#### Scenario: Slash command menu appears on / input
- **GIVEN** the message input is focused
- **WHEN** the user types / in the input
- **THEN** a slash command menu appears showing available commands
- **AND** commands such as /status, /help, and /clear are listed

#### Scenario: Slash command executes selected command
- **GIVEN** the slash command menu is visible
- **WHEN** the user selects and submits a command
- **THEN** the command executes
- **AND** a result indicator appears confirming the action

#### Scenario: File attachment shows preview before send
- **GIVEN** the message input is visible
- **WHEN** the user attaches a file via the file picker
- **THEN** a preview of the attached file appears in the input area showing the filename

#### Scenario: Voice recording button starts and stops recording
- **GIVEN** the message input toolbar is visible
- **WHEN** the user clicks the Record voice button
- **THEN** the recording interface activates with a recording timer
- **AND** clicking the button again stops the recording

> Note: Voice recording has limited test coverage. Full recording-to-transcription behavior may be a gap.

#### Scenario: Context pills display attached context sources
- **GIVEN** a topic has context files attached
- **WHEN** the chat panel is visible for that topic
- **THEN** context pills appear near the input showing the attached filenames

#### Scenario: Plan mode toggle switches input behavior
- **GIVEN** the message input toolbar is visible
- **WHEN** the user clicks the Toggle plan mode button
- **THEN** the input mode switches between normal and plan mode

#### Scenario: @mention menu requires project folder
- **GIVEN** the topic does not have a linked project folder
- **WHEN** the user types @ in the message input
- **THEN** no mention autocomplete menu appears

### Requirement: CHAT-05 — Checkpoints

The system SHALL support creating conversation checkpoints as snapshots, displaying them in a compact timeline view, expanding to see checkpoint details, and rolling back to a previous checkpoint with confirmation.

A rollback SHALL touch only the files THIS chat changed since the checkpoint, decided by a plan built before anything is written (`POST /api/topics/:id/checkpoints/:idx/plan`, `POST /api/topics/:id/turn-checkpoints/plan`). It SHALL never stash or rewrite the whole working tree, and it SHALL never move HEAD.

#### Scenario: Checkpoint bar shows count and timeline dots
- **GIVEN** a topic has one or more saved checkpoints
- **WHEN** the checkpoint timeline component renders
- **THEN** a compact bar displays the checkpoint count (e.g., "3 checkpoints")
- **AND** small colored dots represent the most recent checkpoints (up to 8)
- **AND** dots with a git hash appear in primary color while others use placeholder color

#### Scenario: Checkpoint bar is hidden when no checkpoints exist
- **GIVEN** a topic has no saved checkpoints
- **WHEN** the checkpoint timeline component renders
- **THEN** the component renders nothing (no bar is visible)

#### Scenario: Clicking checkpoint bar expands the timeline
- **GIVEN** the compact checkpoint bar is visible
- **WHEN** the user clicks the bar
- **THEN** the timeline expands to show a detailed list of all checkpoints
- **AND** the bar label changes from "Show" to "Hide"

#### Scenario: Expanded timeline lists checkpoint details
- **GIVEN** the checkpoint timeline is expanded
- **WHEN** checkpoint entries are displayed
- **THEN** each entry shows a colored dot, description text, relative timestamp, and message count
- **AND** checkpoints with a git hash show the abbreviated hash in primary color

#### Scenario: Save button creates a new checkpoint
- **GIVEN** the checkpoint timeline is expanded
- **WHEN** the user clicks the "Save" button with the Plus icon
- **THEN** a new checkpoint is created via the API
- **AND** the new checkpoint appears at the bottom of the timeline list
- **AND** when the topic has a project folder the checkpoint also records a snapshot of the working tree (`treeCommit`), on the same ref namespace as the automatic per-turn checkpoints

#### Scenario: Hovering a checkpoint reveals rollback button and asks for the plan
- **GIVEN** the checkpoint timeline is expanded with entries listed
- **WHEN** the user hovers over a checkpoint entry
- **THEN** a rollback button (rotate-ccw icon) appears on the right side of the entry
- **AND** the entry background highlights on hover
- **AND** the plan preflight for that checkpoint is requested once and cached, so hovering again does not ask again

#### Scenario: Rollback button is disabled with a written reason when the plan is refused
- **GIVEN** the plan preflight answers `canProceed: false` (a turn is still running in this chat, another chat has snapshotted in the folder since, or the snapshot does not exist)
- **WHEN** the rollback button is shown on the hovered entry
- **THEN** the button is disabled
- **AND** its title is the reason in the user's language, never the raw blocker code

#### Scenario: Clicking rollback shows a confirmation dialog that says what the plan says
- **GIVEN** the rollback button is enabled on a checkpoint entry
- **WHEN** the user clicks the rollback button
- **THEN** a confirmation dialog appears, mentioning the checkpoint description and the message count the conversation is cut back to
- **AND** the dialog says how many files come back and how many files the chat created since will be deleted
- **AND** when the plan skipped paths, one line says those paths were changed by somebody else and are left alone, naming up to five of them and folding the rest as "+N more"
- **AND** the dialog never promises a git checkout to a hash

#### Scenario: Confirming rollback restores only the paths of the turn
- **GIVEN** the user confirms a rollback on a checkpoint with a tree snapshot
- **WHEN** the rollback runs
- **THEN** files this chat modified or deleted since the checkpoint are written back from the snapshot
- **AND** files this chat created since the checkpoint are deleted
- **AND** files this chat never touched keep whatever they hold now, uncommitted edits included
- **AND** HEAD stays on its branch and nothing is stashed
- **AND** the conversation is truncated to the checkpoint's message count and later checkpoints are removed

#### Scenario: A path changed by somebody else is skipped and named
- **GIVEN** a path the chat changed was edited again by somebody else after the chat's last snapshot
- **WHEN** the rollback runs
- **THEN** that path is left as it is
- **AND** the response lists it under `skipped` with the reason `changed-after-checkpoint`, and the UI names it

#### Scenario: A refused rollback touches nothing
- **GIVEN** the plan is refused because a turn is still running in this chat or another chat has written in the folder since
- **WHEN** the rollback endpoint is called anyway
- **THEN** it answers 409 with the plan and its blockers
- **AND** no file is touched and the conversation is not truncated

#### Scenario: A legacy checkpoint rolls back the conversation only
- **GIVEN** a checkpoint saved before tree snapshots existed (no `treeCommit`), or a topic without a project folder
- **WHEN** the user rolls back to it
- **THEN** the conversation is truncated and later checkpoints removed
- **AND** nothing on disk is touched
- **AND** the plan preflight answers `canProceed: true, filesRestorable: false` with the blocker `legacy-checkpoint` (or `not-a-repo`), so the button stays enabled and the dialog says in one line that the files cannot come back

#### Scenario: A turn whose end was never recorded is refused, not guessed
- **GIVEN** a turn took its `before` snapshot and its end-of-turn mark was never written (the process died between the two)
- **AND** the working tree has changed since that snapshot, with no turn running now
- **WHEN** the plan is built for that checkpoint
- **THEN** it carries the blocker `no-turn-mark` and restores nothing
- **AND** the reason shown says the files of that turn cannot be told apart from anybody else's

#### Scenario: A turn that wrote nothing still records its end
- **GIVEN** a turn that changed no file
- **WHEN** the turn ends
- **THEN** an end-of-turn mark is recorded anyway, with the same tree as the snapshot before it
- **AND** a later edit by hand does NOT make that checkpoint look like a turn whose end was lost: its plan is empty and safe
- **AND** the checkpoint window counts restore points, so the marks do not halve how far back a chat can go

#### Scenario: Cancelling rollback preserves current state
- **GIVEN** the rollback confirmation dialog is displayed
- **WHEN** the user cancels the dialog
- **THEN** no rollback occurs
- **AND** the checkpoint list remains unchanged

#### Scenario: Rollback failure shows an error notice
- **GIVEN** the user confirms a rollback
- **WHEN** the rollback API call fails
- **THEN** a toast displays a "Rollback failed" message with the error details, or the translated blocker reason when the server refused the plan

#### Scenario: Successful rollback with skipped paths shows a notice
- **GIVEN** the user confirms a rollback whose plan skipped paths
- **WHEN** the rollback succeeds
- **THEN** a toast says how many paths were left alone because somebody else changed them

#### Scenario: Collapsing the timeline hides checkpoint details
- **GIVEN** the checkpoint timeline is expanded
- **WHEN** the user clicks the compact bar again
- **THEN** the detailed checkpoint list collapses
- **AND** only the compact bar with count and dots remains visible

### Requirement: CHAT-CHANGES-01 - Cosa ha toccato questa conversazione

Il sistema SHALL ricavare dalle tool call di scrittura di un topic (`detail.type` `write`
o `edit`) l'elenco dei file che quella conversazione ha creato, modificato o cancellato, e
SHALL esporlo su `GET /api/topics/:id/changes` come `{ files: [{ path, kind, turns, lastAt,
added?, removed? }], git: { root, branch, dirty } | null }`.

Quando il topic lavora dentro un repository git, il sistema SHALL incrociare quei path con
`git status --porcelain` e `git diff --numstat` LIMITATI a quei path: i conteggi e lo stato
descrivono il lavoro di QUESTA conversazione, non lo sporco dell'intero repository. Fuori da
un repository la risposta SHALL restare utile (i path e il tipo dedotto dalle tool call) con
`git: null`.

SOPRA IL COMPOSER della chat - nel blocco di fondo della pane, sulla colonna della chat,
insieme alle altre strisce che stanno sopra l'input (todo, sotto-agenti, checkpoint) - il
sistema SHALL mostrare un chip con il numero dei file del topic; il chip SHALL essere assente
quando la conversazione non ha scritto nulla, e in quel caso il blocco di fondo SHALL restare
all'altezza che aveva. La striscia non SHALL stare nel chrome sopra la barra delle tab ne'
dentro il transcript. L'elenco SHALL aggiornarsi a fine turno (`stream:end`), non a ogni
token.

Il nome del branch SHALL comparire nella striscia SOLO quando il topic e' legato a un
worktree isolato (`worktreeId` non nullo) e il topic lavora dentro un repository: e' il ramo
del topic, che nessun'altra parte dello schermo dice. Per un topic senza worktree la striscia
SHALL mostrare solo il chip dei file, anche quando git ha risposto: il branch e' quello del
progetto, che la sidebar mostra gia'.

Su un topic a cui e' stato dispatchato un task l'elenco SHALL venire dalla gamma di diff del
task, la stessa che disegna il drawer (worktree vivo, poi merge del land, poi commit di
consegna): path relativi al repository e conteggi di git, compresi i file scritti da un comando
di shell o da un sotto-agente. Una tool call SHALL fondersi con la riga della gamma dello stesso
file solo se ha scritto nel worktree del task: finche' esiste, il suo path; dopo la potatura,
la cartella che il ramo `topics/<nome>` nomina (quello della consegna registrata o, senza
consegna, quello del tentativo lanciato nel topic). Le altre scritture SHALL restare righe
proprie. Una riga della gamma SHALL aprire il suo diff dentro la striscia (`CHGSET-03`), letto
dalla stessa gamma del drawer; il drawer del task SHALL restare raggiungibile dal pannello
della striscia, dove si scrivono le note di revisione. Senza una gamma
leggibile, o con una gamma letta dal commit di consegna che contiene piu' file di quanti la
review ne ha misurati in quella consegna, l'elenco SHALL restare quello delle tool call. Un
topic senza task SHALL restare sulle sue tool call anche dentro un worktree: nulla dice di chi
sia la gamma di un worktree che la sidebar puo' aver aperto a un secondo topic.

#### Scenario: il chip compare dopo un turno che ha scritto
- **GIVEN** un topic la cui conversazione contiene una tool call `write` su un file
- **WHEN** l'utente guarda la fine del trascritto della chat
- **THEN** vede il conteggio dei file toccati nella riga sopra il campo, e l'elenco nel pannello che quella riga apre (CHAT-WORK-01)
- **AND** cliccandolo si apre l'elenco con il path relativo e lo stato del file

#### Scenario: una conversazione che non ha scritto niente non mostra il chip
- **GIVEN** un topic le cui tool call sono solo letture, ricerche e comandi
- **WHEN** l'utente guarda la fine del trascritto della chat
- **THEN** non c'e' nessun chip dei file modificati

#### Scenario: un topic senza worktree non mostra il branch
- **GIVEN** un topic non legato a un worktree, la cui conversazione ha scritto dei file
- **WHEN** l'utente guarda la striscia in fondo al trascritto
- **THEN** vede il chip con il conteggio dei file
- **AND** non vede nessun nome di branch, nemmeno se il topic lavora dentro un repository

#### Scenario: un topic legato a un worktree mostra il suo branch
- **GIVEN** un topic con `worktreeId` non nullo, che lavora dentro un repository e ha scritto dei file
- **WHEN** l'utente guarda la striscia in fondo al trascritto
- **THEN** accanto al chip vede il nome del branch del worktree, con la root del repository come titolo

#### Scenario: i conteggi vengono da git e riguardano solo i file del topic
- **GIVEN** un topic dentro un repository con due `write` su file nuovi e un `edit` su un file gia' committato
- **AND** un altro file del repository sporco, che la conversazione non ha mai nominato
- **WHEN** si legge `GET /api/topics/:id/changes`
- **THEN** l'elenco contiene i tre file della conversazione, due come `created` e uno come `modified`
- **AND** ogni riga porta le righe aggiunte e tolte da `git diff --numstat`
- **AND** il file sporco che la conversazione non ha toccato non compare

#### Scenario: dalla riga al diff
- **GIVEN** l'elenco dei file modificati e' aperto
- **WHEN** l'utente clicca su una riga del changeset del topic
- **THEN** il diff di quel file si apre dentro la striscia, senza aprire una pane editor
- **WHEN** l'utente clicca su una riga fuori dal changeset (un file fuori dal repository)
- **THEN** il file si apre nella pane editor, come prima

#### Scenario: il topic di un task atterrato elenca la gamma del land
- **GIVEN** un task atterrato con `merge task <id>` e il suo worktree potato
- **AND** una conversazione che ha scritto `src/a.ts` nel worktree con una tool call, e `gen.sh` con un comando di shell
- **WHEN** si legge `GET /api/topics/:id/changes`
- **THEN** ogni file compare una volta sola, relativo al repository, con i conteggi del merge
- **AND** la riga di `src/a.ts` porta i turni della tool call, quella di `gen.sh` zero turni

#### Scenario: dalla riga della gamma al diff della card
- **GIVEN** l'elenco dei file modificati di un topic di task e' aperto
- **WHEN** l'utente clicca su una riga della gamma del task
- **THEN** il diff di quel file si apre dentro la striscia, con le stesse righe che il drawer
  del task disegna per quel file

#### Scenario: dalla riga della gamma al drawer del task
- **GIVEN** la striscia di un topic di task e' aperta su un file della gamma
- **WHEN** l'utente clicca sul collegamento alla card nel pannello della striscia
- **THEN** si apre il drawer del task sul pannello delle modifiche, con quel file a fuoco

#### Scenario: un topic senza task nel worktree di un altro topic
- **GIVEN** due topic legati allo stesso worktree, nessuno dei due con un task
- **AND** il primo ha scritto e committato dei file, il secondo ha solo letto
- **WHEN** si legge `GET /api/topics/:id/changes` del secondo
- **THEN** l'elenco e' vuoto

Le RIGHE dell'elenco non sono di questa striscia: sono il componente condiviso
descritto da `GIT-FILELIST-01` (lettera di stato, percorso col nome intero,
conteggi o «bin»), lo stesso che monta il chip di consegna di una card e l'intestazione di ogni
file di `UnifiedDiff`. Qui restano il chip, il conteggio, il branch e l'apertura del diff.

### Requirement: CHGSET-01 — Un insieme di modifiche ha un contratto solo, in `shared/`

Il sistema SHALL dichiarare UNA volta, in `shared/change-set.ts`, la forma di un insieme di
modifiche che il pannello del diff legge:

- `ChangeSetFile`: `path`, `additions` e `deletions` (`-1` per un binario), la lettera di
  `--name-status` in `status`, `origPath` solo su rinomina e copia;
- `ChangeSet`: `stat: ChangeSetFile[]`, `patch` (il diff unificato, tagliato al tetto),
  `truncated`, `revs: DiffRevs | null` (`shared/diff-revs.ts`).

Il server SHALL tipizzare con quella dichiarazione cio' che oggi dichiara per conto suo
(`DiffStatEntry`, `server/lib/git-diff-stat.ts:15`, e il ritorno di `gitDiffBundle`,
`server/routes/tasks.ts:547`); il client SHALL derivarne `DiffFileStat` e `DiffBundle`
(`client/src/lib/board.ts:867`, `:893`), con `DiffBundle` che estende `ChangeSet` dei soli
campi della card (`branch`, `range`, `base`, `code`, `source`). Nessun campo del filo SHALL
cambiare nome: le rotte della card e della pubblicazione rispondono lo stesso JSON di oggi.

#### Scenario: tre rotte, una forma
- **GIVEN** un repository con un file modificato, letto dalla rotta del diff di una card,
  da quella della pubblicazione e da quella del changeset di un topic
- **WHEN** ogni risposta passa da `buildFileRows` (`Board/diffFileRows`)
- **THEN** ognuna da' una riga per quel file, con lo stesso `path` e gli stessi conteggi

#### Scenario: una sola dichiarazione
- **WHEN** si cerca `interface ChangeSetFile` e `interface DiffStatEntry` nel repository
- **THEN** la prima compare una volta, in `shared/change-set.ts`, e la seconda non c'e' piu'
  come interfaccia propria

### Requirement: CHGSET-02 — Il changeset di un topic, letto dove si legge il suo elenco

`GET /api/topics/:id/changes` SHALL portare `revs: DiffRevs | null`, risolte con
`revsOfRange` (`server/services/task-diff-range.ts:345`) sullo stesso bersaglio da cui viene
l'elenco:

- topic di un task con una gamma leggibile: la gamma del task, quella del drawer;
- topic dentro un repository, senza task: `{ base: <SHA di HEAD>, head: null }`, perche' il
  Dopo e' l'albero di lavoro;
- topic fuori da un repository, o senza file: `null`.

`GET /api/topics/:id/changes/diff` SHALL rispondere un `ChangeSet` (CHGSET-01) sullo STESSO
bersaglio, risolto una volta per entrambe le rotte:

- topic di un task: la gamma del task senza filtro di path, quindi lo stesso `stat` di
  `GET /api/boards/:p/tasks/:t/diff`; vale anche la stessa guardia dell'elenco sul commit di
  consegna (piu' file di quanti la review ne ha misurati = niente gamma, si torna alle tool call);
- topic senza task: `HEAD` contro l'albero di lavoro, LIMITATO ai path relativi al repository
  che le tool call di scrittura nominano (al piu' `MAX_GIT_PATHS`), file non tracciati compresi
  solo se sono fra quei path: un file sporco che la conversazione non ha nominato non c'e';
- fuori da un repository: `{ stat: [], patch: "", truncated: false, revs: null }`.

`?file=<path>` (con `context=full` e `orig=<path>`) SHALL dare il patch di un file come la
rotta della card (`gitDiffFilePatch`, `server/services/task-diff-file.ts:77`), e SHALL
rispondere `404` `{ code: "not_in_changeset" }` per un path che lo `stat` del changeset non
contiene.

#### Scenario: un file sporco che la chat non ha nominato
- **GIVEN** un topic senza task che ha scritto `a.ts` e `b.ts` in un repository
- **AND** `c.ts` modificato nello stesso checkout da qualcun altro
- **WHEN** si legge `GET /api/topics/:id/changes/diff`
- **THEN** lo `stat` contiene `a.ts` e `b.ts` e non `c.ts`, e il `patch` non nomina `c.ts`
- **AND** `revs.base` e' lo SHA di `HEAD` (40 caratteri esadecimali) e `revs.head` e' `null`

#### Scenario: il topic di una card legge il changeset del drawer
- **GIVEN** il topic a cui e' stato dispatchato un task, con il worktree vivo
- **WHEN** si legge `GET /api/topics/:id/changes/diff` e `GET /api/boards/:p/tasks/:t/diff`
- **THEN** i due `stat` e le due `revs` sono uguali

#### Scenario: revs anche sull'elenco
- **GIVEN** un topic senza task che ha scritto un file in un repository
- **WHEN** si legge `GET /api/topics/:id/changes`
- **THEN** la risposta porta `revs` uguale a quella di `GET /api/topics/:id/changes/diff`

#### Scenario: un file fuori dal changeset
- **WHEN** si chiede `GET /api/topics/:id/changes/diff?file=c.ts` per un file che la
  conversazione non ha nominato
- **THEN** la risposta e' `404` con `code: "not_in_changeset"`

### Requirement: CHGSET-03 — La striscia della chat apre il diff con il pannello unico

La tendina della striscia dei file modificati (`ChangedFilesStrip`, in fondo al trascritto) SHALL
disegnare `UnifiedDiff` sul changeset del topic (CHGSET-02) al posto dell'elenco semplice, con
una sorgente nuova `{ kind: 'topic', topicId }` in `DiffPanelSource`. Ogni riga resta la riga
condivisa `ChangedFileEntry` e, aperta, mostra quello che mostra in una card: il diff, la
coppia Prima/Dopo di un'immagine, «Anteprima» di un `.md` o `.svg`, «File intero»
(`DIFFPV-02`..`DIFFPV-04`).

- `UnifiedDiff` SHALL tenere stabile anche la sorgente `topic`: oggi
  (`client/src/components/Board/UnifiedDiff.tsx:584-590`) ricostruisce la sorgente con due
  soli rami, e un terzo tipo diventerebbe in silenzio una pubblicazione.
- Il changeset SHALL essere chiesto solo a tendina aperta: a ogni apertura, e a tendina aperta
  a ogni nuova lettura di `GET /api/topics/:id/changes` (cioe' a ogni fine turno). Non solo
  quando `revs` o conteggi cambiano: contro `HEAD` una riga riscritta due volte e' +1/-1
  entrambe le volte, e in una chat senza card le `revs` restano `HEAD`/worktree fino a un
  commit, quindi la tendina disegnava il diff di prima. Una risposta arrivata dopo una piu'
  recente SHALL essere scartata.
- Un `409 stale_rev` dalla rotta dei byte SHALL rileggere il changeset, come nella card.
- Nella chat il diff SHALL essere in sola lettura: `UnifiedDiff` senza `review`.
- Sul topic di un task il pannello SHALL portare un collegamento che apre il drawer del task
  su quel file (`openTaskInApp` con `diffFocusFor`), dove si scrivono le note.
- Le righe dell'elenco che il changeset non contiene (un file scritto fuori dal repository,
  oltre `MAX_GIT_PATHS`, o una scrittura fuori dalla gamma del task) SHALL restare righe
  dell'elenco semplice sotto il diff, e aprirsi come oggi.
- La tendina SHALL scorrere al suo interno fino al 60% dell'altezza della finestra, invece
  dei 192px di oggi (`max-h-48`, `ChangedFilesStrip.tsx:76`).

#### Scenario: due file, il diff giusto
- **GIVEN** un topic senza task la cui conversazione ha modificato `a.txt` e creato `b.txt`
  in un repository
- **WHEN** l'utente apre la striscia dei file modificati
- **THEN** vede due righe, `a.txt` e `b.txt`, con i conteggi di git
- **WHEN** clicca su `a.txt`
- **THEN** sotto la riga compaiono le righe `-`/`+` del cambiamento di `a.txt`, e nessuna pane
  editor si apre

#### Scenario: un'immagine cambiata dalla chat
- **GIVEN** una conversazione che ha riscritto `docs/shot.png` in un repository
- **WHEN** l'utente apre quel file nella striscia
- **THEN** compare la coppia Prima/Dopo, con `blob=<revs.base>` e `blob=worktree`

#### Scenario: stessi conteggi, contenuto diverso
- **GIVEN** un topic senza task con la striscia aperta su `a.txt`, la cui riga `due` e' diventata
  `DUE` (+1/-1 contro `HEAD`)
- **WHEN** un turno la riscrive in `TRE` (ancora +1/-1, stesse `revs`) e finisce
- **THEN** la tendina rilegge il changeset e mostra `TRE`
- **WHEN** l'utente chiude e riapre la tendina
- **THEN** il changeset viene riletto di nuovo

#### Scenario: il collegamento compare solo sul topic di una card
- **GIVEN** un topic senza task e il topic di un task, ognuno con la striscia aperta su un file
- **THEN** il collegamento alla card c'e' solo nella striscia del topic del task

### Requirement: CHGSET-04 — I byte del changeset di un topic

`GET /api/topics/:id/changes/diff?file=<path>&blob=<rev>` SHALL seguire le regole di
`DIFFPV-05` (`serveDiffBlob`, `server/services/task-diff-file.ts:117`) sul bersaglio del
topic: solo `revs.base`, `revs.head` o `worktree` della risoluzione di ADESSO, path relativo
senza `..`, symlink che esce `404`, solo le estensioni di `shared/preview-kind.ts`, `413`
oltre 10 MB, byte in streaming. In piu' SHALL rispondere `404` `{ code: "not_in_changeset" }`
per un path che lo `stat` del changeset non contiene: il checkout di un topic senza worktree
e' quello del progetto, e la rotta non e' una finestra su tutto il repository.

#### Scenario: un'immagine che la chat non ha toccato
- **GIVEN** `assets/logo.png` versionato nel repository e mai nominato dalla conversazione
- **WHEN** si chiede `?file=assets/logo.png&blob=<revs.base>`
- **THEN** la risposta e' `404` con `code: "not_in_changeset"` e nessun byte esce

#### Scenario: PNG intatto
- **GIVEN** un PNG scritto dalla conversazione
- **WHEN** si chiede `?file=<path>&blob=worktree`
- **THEN** il `Content-Type` e' `image/png` e i byte sono identici al file su disco

### Requirement: CHAT-TOOL-01 — Lo stato "running" copre l'utilizzo reale del tool

Il sistema SHALL mostrare una tool call come attiva (`running`) per tutta la finestra di
utilizzo reale: dalla partenza della generazione dell'input da parte del modello fino
all'arrivo del risultato — non solo durante l'esecuzione. Il `ToolCall` SHALL registrare
`startedAt`/`endedAt` e la UI SHALL mostrare la durata reale.

#### Scenario: tool con input lungo appare subito
- **GIVEN** un turno claude-code in cui il modello genera un Edit con input corposo
- **WHEN** il modello inizia a scrivere l'input del tool
- **THEN** la riga del tool appare subito in stato running (nome noto, args in arrivo)
- **AND** resta running finché il risultato non arriva

#### Scenario: durata reale visibile
- **GIVEN** una tool call completata
- **WHEN** l'utente guarda la riga
- **THEN** vede la durata effettiva (endedAt − startedAt) accanto allo stato

#### Scenario: args completi al termine della generazione
- **GIVEN** una tool call annunciata con args parziali
- **WHEN** l'input del tool è completo
- **THEN** la riga si aggiorna con gli args completi senza duplicare la call

### Requirement: CHAT-TOOL-02 — Aggregazione dei gruppi di tool call

Il sistema SHALL collassare i gruppi di tool call consecutive con 3 o più call in una
riga di sintesi con conteggi per tool e durata totale, espandibile al click nelle righe
per-call. Con il gruppo ancora in streaming, la sintesi delle call completate e la call
attiva (body aperto) SHALL essere visibili insieme. Finché il gruppo è in fondo a un turno
che si sta ancora scrivendo SHALL restare aperto anche fra una call e la successiva,
sull'ultima finita, e SHALL chiudersi una volta sola: quando segue altro o il turno finisce.
Un click della persona SHALL prevalere anche a turno aperto: chiude il gruppo, che resta chiuso
alle call dopo; il click seguente lo apre con tutte le sue righe.
`waiting_for_input` e sub-agent non
si aggregano mai; gli errori SHALL restare visibili (conteggio) anche a gruppo chiuso.

#### Scenario: gruppo settled collassato con conteggi
- **GIVEN** un messaggio con 12 tool call consecutive completate
- **WHEN** l'utente guarda il messaggio
- **THEN** vede una sola riga di sintesi (es. "12 azioni · Read ×5 · Edit ×3 · Bash ×4")
- **AND** al click si espande nella lista delle 12 righe per-call

#### Scenario: la sintesi dice COSA è stato fatto, non solo quante volte
- **GIVEN** un gruppo collassato con comandi shell e file toccati
- **WHEN** l'utente guarda la riga di sintesi
- **THEN** sotto i conteggi vede gli highlights per tipo (comandi eseguiti, basename
  dei file, pattern cercati, host fetchati), dedupati in ordine di esecuzione

#### Scenario: gruppo live mostra la call attiva
- **GIVEN** un turno in streaming con 5 call completate e una in esecuzione
- **WHEN** l'utente guarda il messaggio
- **THEN** vede la sintesi delle 5 completate e la call attiva col pannello aperto

#### Scenario: fra una call e la successiva il gruppo non si chiude
- **GIVEN** un turno in streaming che fa cinque comandi di fila, con una pausa dopo ognuno
- **WHEN** l'utente guarda il messaggio
- **THEN** il gruppo nasce aperto alla terza call, resta aperto nelle pause e si chiude
  una volta sola, quando arriva il testo

#### Scenario: errore visibile a gruppo chiuso
- **GIVEN** un gruppo settled con una call in errore
- **WHEN** il gruppo è collassato
- **THEN** la sintesi espone il conteggio errori con accento rosso

#### Scenario: il form di input non si aggrega
- **GIVEN** un gruppo di call in cui una è `waiting_for_input`
- **WHEN** il messaggio renderizza
- **THEN** la call col form resta una riga autonoma col form visibile

### Requirement: CHAT-TOOL-06 — Nella chat di un task il lavoro macchina sta in un accordion

Nella chat che è la SESSIONE di un task (topic legato a una scheda di board), il sistema
SHALL ripiegare il lavoro macchina di un turno — messaggi dell'agente senza prosa che
portano solo tool call, sotto-agenti o ragionamento — in UN accordion chiuso di default
per tratto contiguo di lavoro, con una riga di riepilogo (numero di azioni, conteggi per
tool, durata, file scritti, sotto-agenti, errori) e apertura al click sulle stesse righe
per-azione di sempre. Prosa dell'agente, domande all'umano, consegne e messaggi umani
SHALL restare in chiaro. Il sistema SHALL NON ripiegare ciò che aspetta una persona
(`waiting_for_input`, permessi) né il lavoro ancora in corso, e SHALL NON riordinare la
cronologia: la prosa scritta a metà turno resta al suo posto e spezza il tratto. In una
chat che non è la sessione di un task il comportamento SHALL restare invariato.

#### Scenario: dieci azioni dietro una riga sola
- **GIVEN** la chat di un task con un messaggio umano, dieci tool call in dieci messaggi,
  una risposta in prosa e una domanda all'umano
- **WHEN** l'utente apre la chat
- **THEN** vede un accordion chiuso che dichiara «10 azioni», i conteggi per tool, la
  durata e i file scritti
- **AND** nessuna riga per-azione è a schermo
- **AND** la prosa e la domanda sono visibili

#### Scenario: il click restituisce tutto
- **GIVEN** l'accordion chiuso del turno
- **WHEN** l'utente lo apre
- **THEN** dentro ci sono le stesse righe per-azione che il transcript renderizzava prima

#### Scenario: una chat normale non cambia
- **GIVEN** la stessa sequenza di messaggi in una chat che non è la sessione di un task
- **WHEN** l'utente la apre
- **THEN** non c'è nessun accordion di turno e le corse di tool si vedono come prima
  (CHAT-TOOL-02)

#### Scenario: ciò che aspetta una persona non si piega
- **GIVEN** un turno in cui una call è `waiting_for_input` o è ancora in esecuzione
- **WHEN** il transcript renderizza
- **THEN** quel messaggio resta in chiaro, fuori dall'accordion

### Requirement: CHAT-TOOL-03 — Niente flash del pannello per i tool rapidi

Il body auto-aperto di una tool call running SHALL aprirsi solo se l'esecuzione supera i 5 secondi; un file
che si sta scrivendo ha la sua regola (CHAT-TOOL-19). Da chiusa la riga SHALL dire dal primo istante che cosa fa,
col segno che lavora e i secondi che scorrono, anche se il comando non ha ancora scritto niente. Un body aperto da
solo NON SHALL chiudersi quando il comando finisce: si piega col suo gruppo o, se è da solo, a fine turno, dopo un
minimo di ~1.5s dall'apertura. La soglia conta dall'inizio della call: una riga
montata di nuovo a comando già avviato (la corsa che diventa gruppo, la chat aperta a metà)
SHALL nascere aperta. Un toggle esplicito dell'utente SHALL sempre
prevalere sull'automatismo.

#### Scenario: tool istantaneo non sfarfalla
- **GIVEN** una tool call che completa in meno di 5 secondi
- **WHEN** la call passa da running a success
- **THEN** il body non si è mai auto-aperto (nessun flash open/close)

#### Scenario: il comando lungo si apre una volta e si chiude una volta
- **GIVEN** un comando di 7 secondi, da solo, in un turno che poi continua
- **WHEN** ha girato per 1 secondo
- **THEN** la riga è chiusa e dice che cosa fa, col segno che lavora e i secondi
- **WHEN** passano i 5 secondi, poi il comando finisce
- **THEN** il body si apre, resta aperto finché il turno continua e si chiude quando finisce

### Requirement: CHAT-FOLD-01 — A fold opened by hand does not move the transcript

Every expand/collapse surface a person can click in a topic's chat (a run of tool
calls, a single tool row and its lazily fetched output, a sub-agent card, the
folded work of a finished turn, a reasoning row, the details of a turn error, a
long code block, the compaction recap, a dispatcher envelope, a process exit
line, the body of a message that is a `/command`) SHALL keep the header that was clicked at the same position on screen
(within 1 px, vertically and horizontally) in every painted frame while its body
opens or closes, and nothing above that header SHALL move. The body grows or
shrinks below the header in one continuous change: a body SHALL NOT appear as a
placeholder and then jump to its real height (a trimmed tool output is fetched
before the reveal, within a bound). This holds both with the chat at its bottom,
where the list follows new output, and in the middle of a long history.

A toggle by hand takes the view from the bottom-follow for that toggle, like a
scroll does: the list does not re-pin to the bottom while the body settles, and
afterwards the follow comes back only when the reader is at the true bottom again
(or sends, or asks for the bottom). A second click on the same header while it
is still closing (a quick close and reopen) is part of the same hold, not a
scroll, and the body turns back from where it is: it does not first jump shut
and then reopen. Closing a fold near the end keeps the missing height as empty room below
the last row instead of pulling every row down; that room is given back as soon
as it is out of sight or filled by new output, and a scroll down past the end
(wheel or finger) takes it away by the same amount, so the last row comes back
onto the composer under the reader's own hand. Motion
is the shared height animation of the body (`MOTION.base`), and nothing animates
under `prefers-reduced-motion`.

The strips of the chat's work (the goal and its steps, the live work, the files
this chat touched, the checkpoints) are in its work panel, beside or over the
text (CHAT-WORK-01): opening one there moves nothing in the transcript. A
command's row opens its log under itself (SUBSTRIP-02) and stays under the
pointer.

#### Scenario: opening a fold at the bottom of the chat
- **GIVEN** a chat at its true bottom whose last message holds a closed fold
- **WHEN** the person clicks the fold's header
- **THEN** in every frame for 900 ms the header stays within 1 px of where it was, horizontally too
- **AND** the message row above it does not move
- **AND** the body opens below the header, in one run of growth

#### Scenario: closing a fold at the bottom of the chat
- **GIVEN** the same fold, open, with the chat at its bottom
- **WHEN** the person clicks the header again
- **THEN** the header and the rows above it stay where they were while the body closes
- **AND** the room left below the last row is given back when the reader scrolls up or new output arrives

#### Scenario: closed and reopened at once at the true bottom
- **GIVEN** a fold open at the end of the chat, read down to the true bottom
- **WHEN** the person presses its header twice in a row, the second press while the body is still closing
- **THEN** the header stays within 1 px of where it was in every frame
- **AND** the body turns back from the height the close had reached, never lower
- **AND** the fold ends open

#### Scenario: the room left near the end scrolls away
- **GIVEN** a tall fold near the end closed with its header near the top of the view, leaving empty room below the last row
- **WHEN** the reader scrolls down with the wheel
- **THEN** the room goes and the last row rests on the composer again

#### Scenario: a fold in the middle of a long history
- **GIVEN** a reader who scrolled two screens up with the wheel
- **WHEN** they open and then close a fold there
- **THEN** the header and everything above it stay where they were in every frame of both

#### Scenario: a trimmed tool output does not pop in
- **GIVEN** a finished tool row whose output the history shipped blank
- **WHEN** the person opens it
- **THEN** the body opens onto the whole output in one run, not onto a loading line that the output pushes down later

#### Scenario: a strip at the end of the transcript
- **GIVEN** the goal bar, the todo strip or the changed-files strip at the end of the transcript, with the chat at its bottom
- **WHEN** the person opens and closes it
- **THEN** the strip's header stays where it was
- **AND** the newest row stays in sight above the opened list

#### Scenario: a docked list open while the agent writes
- **GIVEN** the todo strip open with the chat at its bottom
- **WHEN** the agent streams new output
- **THEN** the newest streamed word is painted in sight, not under the list

#### Scenario: the follow comes back
- **GIVEN** a fold opened by hand at the bottom, its body now below the fold
- **WHEN** new output arrives
- **THEN** the view stays on the header the person opened
- **AND** once the reader scrolls back to the true bottom, or sends, new output is followed again

### Requirement: CHAT-END-01 — The questions of a chat are the end of its transcript

The questions a chat asks SHALL be drawn at the end of the transcript, inside its
scroll, after the last message and on the composer's column. The rest of its
work (the goal, the live work, the checkpoints, the files it touched) stood there
too until 28/12: it is in the work panel now (CHAT-WORK-01). The block docked over
the composer SHALL keep only what belongs to the send and the one row that says
how the chat stands (CHAT-WORK-02). A chat with no messages has no transcript to
hold the questions: there they are in the composer's block.

A reader, at the bottom or further up, SHALL see no text move when work starts,
grows or ends.

#### Scenario: work comes and goes under a reader
- **GIVEN** a chat with messages, read at its bottom
- **WHEN** one of its commands starts and then its goal is set
- **THEN** the last words and the composer's block stay where they were
- **AND** neither the transcript nor the composer's block holds the command's row or the goal: the panel does

#### Scenario: a reader further up does not move
- **GIVEN** a reader who scrolled up the same chat with the wheel
- **WHEN** a command's row arrives in the panel and another leaves
- **THEN** the message they are reading stays where it was on screen

### Requirement: CHAT-TOOL-04 — Codice formattato nei body dei tool

Il sistema SHALL evidenziare la sintassi del codice mostrato nei body dei tool
(Read/Write/Edit content, comando Shell) con l'infrastruttura hljs esistente, derivando
la lingua dall'estensione del file. Il fallback per lingua ignota/oversize/tokenizer
non pronto SHALL restare il testo piatto attuale.

#### Scenario: Read di un file TypeScript evidenziato
- **GIVEN** una tool call Read completata su un file `.ts`
- **WHEN** l'utente espande il body
- **THEN** il contenuto mostra token evidenziati (keyword, stringhe) come i code fence

#### Scenario: fallback su lingua ignota
- **GIVEN** una tool call Read su un file con estensione non riconosciuta
- **WHEN** l'utente espande il body
- **THEN** il contenuto renderizza come testo monospace piatto (comportamento attuale)

#### Scenario: risultato JSON o diff evidenziato
- **GIVEN** una tool call completata il cui risultato è JSON valido o un diff git
- **WHEN** l'utente espande il body
- **THEN** il risultato mostra token evidenziati, con la lingua dedotta dal contenuto
- **AND** un risultato non riconosciuto, un JSON rotto o un testo oltre la soglia resta testo piatto

### Requirement: CHAT-CACHE-01 — I provider SDK marcano il prefisso stabile come cacheabile

Il sistema SHALL marcare con un breakpoint di prompt caching le porzioni ripetute del
prefisso inviato ai provider che parlano direttamente con l'SDK Anthropic, in modo che le
richieste successive della stessa conversazione le rileggano dalla cache invece di
riprefillarle.

#### Scenario: Gli schemi dei tool sono cacheati

- **GIVEN** una richiesta che include definizioni di tool
- **WHEN** vengono costruiti i parametri per il provider
- **THEN** l'ultima definizione di tool porta un marker di cache effimera

#### Scenario: Il preambolo di sistema è cacheato

- **GIVEN** una richiesta con un messaggio di sistema non vuoto
- **WHEN** vengono costruiti i parametri per il provider
- **THEN** il preambolo di sistema è espresso come blocchi di testo
- **AND** l'ultimo blocco porta un marker di cache effimera

#### Scenario: La conversazione fino al turno corrente è cacheata

- **GIVEN** una richiesta con almeno un messaggio in conversazione
- **WHEN** vengono costruiti i parametri per il provider
- **THEN** l'ultimo messaggio porta un marker di cache effimera

#### Scenario: Le immagini vecchie tolte non fanno riscrivere ciò che le precede

- **GIVEN** una conversazione del motore nativo con più immagini di quante ne può tenere
- **WHEN** una richiesta toglie le più vecchie
- **THEN** un marker prima dell'immagine viva più vecchia fa rileggere dalla cache tutto ciò che la precede

#### Scenario: Non si superano i breakpoint consentiti

- **GIVEN** una richiesta con tool, sistema e conversazione tutti presenti
- **WHEN** vengono costruiti i parametri per il provider
- **THEN** il numero totale di marker di cache non supera quattro

#### Scenario: Una richiesta senza parti stabili resta invariata

- **GIVEN** una richiesta senza tool, senza sistema e senza messaggi
- **WHEN** vengono costruiti i parametri per il provider
- **THEN** nessun marker di cache viene applicato

### Requirement: CHAT-DEF-01 — La chat funziona senza toggle di Settings

Il sistema SHALL rendere la chat strutturata utilizzabile out-of-the-box: creare una nuova
chat e inviare un messaggio SHALL funzionare senza che l'utente attivi alcun toggle in
Settings, quando è disponibile almeno un provider chat `ready`.

#### Scenario: nuovo topic invia e riceve con provider subscription pronto
- **GIVEN** `claude-code` è `ready` e `claude` (SDK) non ha una API key usabile
- **WHEN** l'utente crea un nuovo topic e invia un messaggio senza scegliere un provider
- **THEN** il messaggio viene dispatchato a `claude-code` (non a `claude`)
- **AND** l'utente riceve una risposta assistita (nessun "No response received")

#### Scenario: le entry-point di creazione chat sono visibili di default
- **GIVEN** un'installazione con impostazioni di default
- **WHEN** l'utente apre l'app
- **THEN** le affordance di nuova chat (sidebar +, ⌘⇧N, command palette) sono disponibili
- **AND** non è necessario abilitare `enableNewChat` in Settings

### Requirement: CHAT-DEF-02 — Default provider onesto e subscription-first

Il sistema SHALL NON considerare connesso/usabile un provider `claude` (SDK) privo di API
key, e SHALL preferire come default automatico il path coperto da subscription
(`claude-code`, poi `codex`) rispetto ai path metered (`claude`, `openai`) quando il default
corrente non è connesso. L'override esplicito (`AI_PROVIDER`) e la scelta per-topic SHALL
avere sempre la precedenza.

#### Scenario: claude senza key non è il default
- **GIVEN** `claude` è registrato ma senza API key usabile, e `claude-code` è connesso
- **WHEN** il registro ricalcola il default
- **THEN** `claude` non è riportato connesso
- **AND** il default risolto è `claude-code`

#### Scenario: override esplicito rispettato
- **GIVEN** `AI_PROVIDER=claude` o un topic con `provider` esplicito
- **WHEN** si risolve il provider
- **THEN** viene usato il provider richiesto, non il default subscription-first

### Requirement: CHAT-DEF-03 — Lista modelli aggiornata nel picker

Il sistema SHALL esporre per `claude-code` la lista dei modelli correnti supportati dalla
CLI installata, con il modello configurato in testa (così `models[0]` resta il default
effettivo). Il ProviderModelPicker SHALL mostrare questi modelli come selezionabili.

#### Scenario: il picker mostra modelli correnti
- **GIVEN** il provider `claude-code` è `ready`
- **WHEN** l'utente apre il ProviderModelPicker
- **THEN** vede i modelli correnti (Opus 4.8 / Sonnet / Haiku / Fable 5), non versioni datate
- **AND** selezionandone uno, i turni successivi usano quel modello

### Requirement: CHAT-DEF-04 — Controlli del composer sensati e cablati

Ogni controllo interattivo del composer chat SHALL essere cablato a un handler funzionante,
avere label/tooltip sensati, e riflettere lo stato reale. Le slash-command e la voce
`/model` SHALL riferirsi a funzionalità e modelli realmente disponibili.

#### Scenario: i pulsanti del composer rispondono
- **GIVEN** un topic chat aperto
- **WHEN** l'utente usa attach, plan mode, fast mode, context ring, provider/model picker,
  mic, overflow (slash-command + voice) e il pulsante unificato send/queue/stop
- **THEN** ciascuno esegue la sua azione senza errori
- **AND** nessuna slash-command punta a una feature rimossa

### Requirement: FAST-MODE-01 — The ⚡ toggle sits in the composer's left cluster and flips on click

The chat composer SHALL render a Fast Mode toggle (`data-testid="chat-input-fast-mode"`)
between the `+` add menu and the context ring, starting OFF, flipping `aria-pressed`
on each click and carrying an amber background token (`bg-amber-500/10`) while ON. The
button exists only when the providers snapshot reports Fast Mode with no blocking
`reason`.

> Written from the test; the chat-fast-mode proposal said the order was
> Attach → Plan mode → Fast mode → Context ring. The shipped row is
> `+` menu → Fast mode → Context ring: the Plan toggle was removed (planning is an
> autonomy level, not a prompt flag) and the paperclip moved inside the `+` menu.

#### Scenario: The toggle renders in order and flips
- **GIVEN** a topic chat is open and the providers snapshot reports fast mode as available (`reason: null`)
- **WHEN** the composer renders
- **THEN** the `+` add menu, the fast-mode button and the context ring are all visible, left to right in that order
- **AND** no "toggle plan mode" button and no "Attach file" button exist in the row
- **AND** the fast-mode button has `aria-pressed="false"`
- **WHEN** the user clicks the fast-mode button
- **THEN** `aria-pressed` becomes `"true"` and the button's class list contains `bg-amber-500/10`
- **WHEN** the user clicks it again
- **THEN** `aria-pressed` returns to `"false"`

### Requirement: FAST-MODE-02 — A message sent with Fast ON carries `fastMode: true`

The system SHALL include `fastMode: true` in the body of the `POST /api/chat` request
issued for a message sent while the toggle is ON.

#### Scenario: The flag reaches the chat request
- **GIVEN** a topic chat is open with fast mode available
- **WHEN** the user turns the fast-mode toggle ON and sends a message
- **THEN** the `POST /api/chat` body carries `fastMode: true`
- **AND** it does not carry a truthy `planMode`

### Requirement: FAST-MODE-03 — Fast and planning coexist, and planning does not travel as a client flag

The system SHALL allow Fast Mode to be ON while the composer's autonomy level selects
planning, and the client SHALL NOT send a `planMode` field: the plan is applied
server-side from the autonomy level (`planModeFor`), not from a per-turn prompt flag.

> Written from the test; the chat-fast-mode proposal said the request would carry both
> `planMode: true` AND `fastMode: true`. The shipped request carries `fastMode` only.

#### Scenario: Autonomy set to ask, Fast ON, one flag on the wire
- **GIVEN** a topic chat is open with fast mode available
- **WHEN** the user sets the composer autonomy control to `ask`
- **AND** turns the fast-mode toggle ON and sends a message
- **THEN** the autonomy control reports `data-level="ask"`
- **AND** the `POST /api/chat` body carries `fastMode: true`
- **AND** the body has no `planMode` field at all

### Requirement: CCPROV-01 — Claude Code Provider Registration

> Promoted from `2026-05-16-claude-code-provider`; only the registration half is stated. The process-lifecycle scenarios of the original text (spawn flags, the 15-minute inactivity kill, the 2-hour max lifetime, SIGTERM then SIGKILL on stop) are exercised by unit tests under `server/providers/` that claim no requirement id, so they are not restated as scenarios here.

> Reread 27/08/2026 against the code, unchanged: the provider still declares those four capabilities and `GET /api/providers` still answers with the array, every entry carrying `name`, `connected` and `capabilities` (plus `isDefault`, which contradicts nothing).

The system SHALL register the Claude Code CLI as an AI provider named `claude-code`, declaring the capabilities `streaming`, `tools`, `sessions` and `abort`, and SHALL expose every registered provider over `GET /api/providers`.

#### Scenario: The providers endpoint lists the registered providers
- **GIVEN** the server has run provider initialisation
- **WHEN** a client issues `GET /api/providers`
- **THEN** the response SHALL carry a `providers` array with at least one entry
- **AND** every entry SHALL expose `name`, `connected` and `capabilities`

### Requirement: CCPROV-02 — Streamed Turns Render Text And Tool Cards

> Promoted from `2026-05-16-claude-code-provider`, rewritten from provider-callback wording to the visible end of the stream, which is what the covering tests assert. The original scenarios about `onTextDelta`/`onToolStart`/`onToolResult` fan-out, error propagation from the child process and per-session serialisation of concurrent messages live at unit level and are claimed by no test id.

> Reread 27/08/2026 against the code, and REWRITTEN twice. (a) The card shows a NORMALISED label, not the raw tool name: `Bash` reads `Shell`, an MCP tool reads `server · tool` (`buildToolDisplayLabel`, `client/src/components/Chat/toolDetail.ts`). (b) The card is not placed at the exact offset: the split moves to the nearest paragraph boundary, and the exact offset is used only when the text has no paragraph break (`client/src/components/MessageContent.tsx`).

The system SHALL render a streamed assistant turn incrementally: the assistant text as it arrives, and one tool card for every tool the turn uses. The card SHALL carry the tool's DISPLAY LABEL, which is the same word whatever CLI produced the call (`Bash` renders as `Shell`, an MCP tool as `server · tool`), and the raw name SHALL pass through when no label is known. The card SHALL be placed at the paragraph boundary nearest to the offset where the call happened, and at the exact offset when the text holds no paragraph break. A card SHALL render whether the call succeeded or failed, and a turn that uses several tools SHALL render one card per tool.

#### Scenario: A streamed turn renders its text and a card for the tool it used
- **GIVEN** an open topic with the message input ready
- **WHEN** the user sends a message and the turn streams back text plus a `Read` (or `Bash`) tool call
- **THEN** the assistant text SHALL appear in the message area
- **AND** a tool card SHALL appear alongside it, its `[data-testid="tool-call-name"]` carrying the label of that tool (`Read` for `Read`, `Shell` for `Bash`)

#### Scenario: A failed tool call still renders its card
- **GIVEN** a streamed turn whose tool call comes back as an error
- **WHEN** the turn is rendered
- **THEN** the assistant text SHALL appear
- **AND** the tool card SHALL still render with the tool's name

#### Scenario: Several tool calls in one turn each render a card
- **GIVEN** a streamed turn that uses `Grep` and then `Read`
- **WHEN** the turn is rendered
- **THEN** a card SHALL appear for each of the two tools
- **AND** the text that follows the calls SHALL appear after them

### Requirement: CCPROV-05 — Claude Code Provider Configuration

> Promoted from `2026-05-16-claude-code-provider`; the environment-defaults scenario was rewritten. It pinned `claude-sonnet-4-6` as the default model and the model list has since moved on (see CHAT-DEF-03), so no model id is stated here; the workspace scenarios state the resolution order that actually ships.

> Reread 27/08/2026 against the code, unchanged: the PATCH still writes the `provider` column and `GET /api/topics` reads it back, and the workspace still resolves a `ready` and existing worktree first, then the project path, then nothing. The resolution lives in `server/providers/claude-code.ts`, not in a file named after its own test.

The system SHALL let a topic select `claude-code` as its provider and SHALL persist that choice on the topic. The working directory of a Claude Code session SHALL be resolved from the topic: its bound worktree when that worktree is ready, otherwise the project checkout.

#### Scenario: A topic is switched to the claude-code provider
- **GIVEN** an existing topic
- **WHEN** the client issues `PATCH /api/topics/:id` with `{ provider: "claude-code" }`
- **THEN** `GET /api/topics` SHALL report that topic with `provider: "claude-code"`

#### Scenario: The session workspace follows the topic's binding
- **GIVEN** a topic bound to a project checkout
- **WHEN** the workspace for its session is resolved
- **THEN** the workspace SHALL be the project checkout
- **AND** a `ready` worktree bound to the topic SHALL win over the project path
- **AND** a pending or errored worktree SHALL fall through to the project path

#### Scenario: A topic with no usable project directory yields no workspace
- **GIVEN** a topic whose project directory does not exist, or a topic with no project at all
- **WHEN** the workspace for its session is resolved
- **THEN** the resolution SHALL yield nothing
- **AND** the caller SHALL fall back to the home directory rather than spawn in a dead cwd

### Requirement: CHAT-COMPOSER-01 - Removing one attachment out of several does not SEND the message

The composer is a `<form onSubmit>`, and inside a form a `<button>` with no `type`
IS a submit button. The little "x" on an attachment chip SHALL declare
`type="button"`: without it, a click that only tidies the tray submits the draft
with the wrong attachment set.

The obvious round - one attachment, click its x - CANNOT see the defect: the
handler drops the file, React re-renders before the browser runs the button's
submit step, and the chip has already left the DOM, so it has no form owner and
nothing is submitted. The bench SHALL therefore start from TWO attachments, where
the chips are keyed by index and the clicked button is still inside the form when
the submit step runs.

Both chip flavours SHALL be covered, because they are two components: the
paperclip chip and the image thumbnail.

#### Scenario: The x on the first of two attachments
- **GIVEN** a composer holding two attachments
- **WHEN** the x of the first one is clicked
- **THEN** the attachment SHALL be removed
- **AND** no message SHALL be sent, and no upload or chat request SHALL leave

### Requirement: CHAT-COMPOSER-02 - What is typed as a chat opens is what gets sent

The composer SHALL take its saved draft (`draft:<topicId>` in localStorage) in
the render that mounts the chat, or that brings another topic to the same pane,
and never in an effect after that render. An effect runs after the commit, and
when the render was not a synchronous one it runs a task later:
a keystroke that lands in between was overwritten by the draft saved before it,
and the Enter after it found an empty field and sent nothing, with no word on
screen. Seen on 08/10 in a WebKit run on a loaded Mac: a `fill` and an Enter in a
chat that had just opened, then no bubble, no POST /api/chat and an empty
composer.

Measured on the Mac the same day: in both ways of opening below, the composer
commits in a synchronous render and its effects run in the same task, so no
keystroke from outside lands first unless the machine is loaded. The bench SHALL
therefore type in the commit that first shows the composer, before that commit's
effects, which is the order of the run that lost its message.

#### Scenario: Typed as the page opens the chat
- **GIVEN** a chat in front of its project window as the page loads
- **WHEN** text is typed into its composer in the commit that first shows it, and Enter is pressed
- **THEN** the composer SHALL still hold the text before Enter
- **AND** the message SHALL appear in the transcript and reach the engine

#### Scenario: Typed as a click on its tab opens the chat
- **GIVEN** a chat open as a tab of its project window and never shown
- **WHEN** its tab is clicked, text is typed into its composer in the commit that first shows it, and Enter is pressed
- **THEN** the message SHALL appear in the transcript and reach the engine

### Requirement: CHAT-RND-01 — Syntax Highlighting In Code Blocks

> Promoted from `2026-07-10-chat-rendering-parity` and translated into English. The safe-degradation scenario (unknown language, blocks over 50 000 characters, tokenizer failure) is not restated: no test exercises it. The behaviour is in `highlightCode`, which returns null in those cases and leaves the block plain.

> Reread 27/08/2026 against the code, and NARROWED: two more cases ship plain, and neither was stated. The line-numbers view renders per row and stays plain by construction, and while a block is still streaming the tokenizer is fed a deferred copy, so the block renders plain until the deferred text catches up with the live one (`client/src/components/MessageContent.tsx`).

Code blocks in messages whose fence names a known language SHALL be rendered with syntax highlighting. Highlighting SHALL degrade to plain text, never to an error or to a stale snapshot, in the cases where it cannot hold: unknown language, oversize block, tokenizer failure, the line-numbers view, and the interval while a streaming block's deferred copy trails the text on screen.

#### Scenario: A javascript fence is tokenised
- **GIVEN** an assistant message containing a fence marked `javascript` with a keyword and a comment
- **WHEN** the message is rendered
- **THEN** the code block SHALL contain distinct token elements for the keyword and for the comment

### Requirement: CHAT-CONV-01 — Regenerate As A Sibling Branch

> Promoted from `2026-07-11-chat-conversation-pack` and translated into English. The "regenerate is not offered during streaming" scenario was rewritten: what ships is a per-message guard (the action is absent on a partial message) plus a 409 from the endpoint, and no test claims the streaming case, so only the offered-on-a-completed-message half is stated.

> Reread 27/08/2026 against the code, unchanged: the endpoint still forks a sibling under the anchor, truncates the prompt there, refuses a non-assistant message with 400 and a live stream with 409, and the action is still hidden on a partial message. Since then the prompt also carries the measurements of the turn being replaced (`CHAT-CONV-04`), which adds to this text and does not contradict it.

The system SHALL offer Regenerate on any completed assistant reply, not only on failed ones. Regenerating SHALL fork a new assistant sibling under the same anchor user message, leaving the previous reply reachable through the branch arrows, and SHALL truncate the prompt sent to the provider at the anchor so the model never sees the answer it is replacing. The endpoint SHALL refuse anything that is not an assistant message.

#### Scenario: The regenerate action is offered on a completed assistant reply
- **GIVEN** a topic whose thread ends in a completed assistant reply
- **WHEN** the user hovers that message
- **THEN** the message toolbar SHALL offer the regenerate action

#### Scenario: A regenerated reply becomes the active sibling
- **GIVEN** an assistant reply already exists under a user message
- **WHEN** a second assistant reply is forked under the same parent
- **THEN** it SHALL take the next branch index
- **AND** it SHALL become the active branch, the earlier reply staying reachable

#### Scenario: Only assistant messages can be regenerated
- **GIVEN** a user message, or an id that no message has
- **WHEN** `POST /api/messages/:id/regenerate` is issued for it
- **THEN** the request SHALL be refused instead of starting a turn

### Requirement: CHAT-CONV-02 — Message Deletion Takes Its Subtree

> Promoted from `2026-07-11-chat-conversation-pack` and translated into English; the substance is unchanged.

> Reread 27/08/2026 against the code, unchanged: `DELETE /api/messages/:id` still runs subtree, dense renumbering and active-pointer repair in one transaction and returns the active thread, and the button still arms before it deletes.

The system SHALL let the user delete a message. Deletion SHALL remove the whole descendant subtree, renumber the surviving siblings densely and repair the active-branch pointer, returning the resulting active thread. The UI SHALL require a two-click confirmation, and the removal SHALL be server truth.

#### Scenario: Delete with confirmation, and it survives a reload
- **GIVEN** a thread with a user question and the assistant reply under it
- **WHEN** the user clicks Delete on the reply and clicks the armed button again
- **THEN** the reply SHALL disappear from the thread
- **AND** after a full page reload the question SHALL still be there and the reply SHALL NOT

#### Scenario: Deleting a message takes its descendants with it
- **GIVEN** a message that has descendants
- **WHEN** it is deleted
- **THEN** the descendants SHALL be removed as well
- **AND** the response SHALL carry the shortened active thread

#### Scenario: Deleting a sibling renumbers the survivors densely
- **GIVEN** a parent with several sibling branches
- **WHEN** one sibling is deleted
- **THEN** the surviving siblings SHALL be renumbered without gaps
- **AND** the active-branch pointer SHALL be repaired to a branch that still exists

### Requirement: CHAT-CONV-03 — Conversation Export

> Promoted from `2026-07-11-chat-conversation-pack` and translated into English; the promise of roles and timestamps in the exported file was narrowed to the message contents, which is what the covering test reads back.

> Reread 27/08/2026 against the code, and WIDENED back: the promotion note narrowed the promise to the message contents because that is all the covering test reads back, but the exported file does carry a heading per message with the role and the local timestamp, and the topic name as its title. A requirement that promises less than the code does leaves the rest free to disappear unnoticed. The entry is offered only when the thread has at least one message.

The system SHALL export the active thread as a downloadable Markdown file from the composer's tools menu, when that thread holds at least one message. The file SHALL open with the topic name and SHALL carry, for every message of the active thread, a heading naming the author (the person or the assistant) with the message's timestamp, followed by its content.

#### Scenario: Export downloads a markdown file carrying the thread
- **GIVEN** a topic with messages
- **WHEN** the user opens the composer's tools menu and chooses Export conversation
- **THEN** a file whose name ends in `.md` SHALL be downloaded
- **AND** its content SHALL contain the messages of the active thread, each under a heading naming its author

### Requirement: REAL-TC-01 — Tool Calls Stored In History Render As Cards

> Promoted from `2026-05-16-real-e2e-tool-calls-and-media`; the test ids were corrected against what ships. The row is `[data-testid="tool-call-row-<id>"]` (the change said `tool-call-<id>`), and the error status is an attribute on that row, `data-status="error"`, not a separate `[data-testid="tool-call-status"]` element.

> Reread 27/08/2026 against the code, unchanged: `tool-call-row-<id>`, `tool-call-name`, `tool-call-args`, `tool-call-result`, `tool-call-error` and `data-status` all still ship, and the rows are still sorted by content offset. `Read` is one of the tools whose label equals its name, so the scenario below stays literal (see `CCPROV-02` for the tools where it does not).

The system SHALL render a tool card for every tool call stored on a message, when that message is loaded from chat history.

#### Scenario: A stored tool call renders a row carrying the tool name
- **GIVEN** a message in the database with a tool call `{ name: "Read", args: { path: "/src/app.ts" }, status: "success" }`
- **WHEN** the user opens the topic holding that message
- **THEN** a `[data-testid="tool-call-row-<id>"]` element SHALL be visible
- **AND** its `[data-testid="tool-call-name"]` SHALL contain "Read"

#### Scenario: The card expands to show arguments and result
- **WHEN** a rendered tool-call row is clicked
- **THEN** a `[data-testid="tool-call-args"]` element SHALL show the call's arguments
- **AND** a `[data-testid="tool-call-result"]` element SHALL show the call's result

#### Scenario: A failed tool call renders with the error status
- **GIVEN** a stored tool call with `status: "error"` and `error: "Permission denied"`
- **WHEN** the message is loaded
- **THEN** its row SHALL carry `data-status="error"`
- **AND** expanding it SHALL show `[data-testid="tool-call-error"]` containing "Permission denied"

#### Scenario: Several tool calls on one message render in offset order
- **GIVEN** a message with three tool calls at content offsets 0, 50 and 120
- **WHEN** the message is loaded
- **THEN** three tool-call rows SHALL be visible
- **AND** they SHALL appear top to bottom in the order of their content offsets

### Requirement: REAL-TC-02 — Media Stored In History Renders

> Promoted from `2026-05-16-real-e2e-tool-calls-and-media` unchanged: the element ids in the original text are the ones that ship.

> Reread 27/08/2026 against the code, unchanged: `media-image` with its `src`, `media-file` and `media-file-name` are still the ids that ship.

The system SHALL render a media component for every path stored in a message's `media`, when that message is loaded from chat history.

#### Scenario: An image path renders as a media image
- **GIVEN** a message in the database with `media: ["/uploads/test-screenshot.png"]`
- **WHEN** the user opens the topic holding that message
- **THEN** a `[data-testid="media-image"]` element SHALL be visible
- **AND** its `src` SHALL contain the media path

#### Scenario: A file path renders as a named media file
- **GIVEN** a message in the database with `media: ["/uploads/test-report.pdf"]`
- **WHEN** the message is loaded
- **THEN** a `[data-testid="media-file"]` element SHALL be visible
- **AND** a `[data-testid="media-file-name"]` element SHALL contain "test-report.pdf"

### Requirement: REAL-TC-03 — Live Streaming Produces Visible Tool Cards

> Promoted from `2026-05-16-real-e2e-tool-calls-and-media`; the selector was corrected to the shipped prefix `tool-call-row-`.

> Reread 27/08/2026 against the code, unchanged: the check still waits 30 seconds for a `tool-call-row-` element with a non-empty name, and still skips with the annotation "Gateway unavailable" instead of failing.

When a live chat turn uses a tool, the system SHALL render the tool card in real time through the whole unmocked pipeline (server stream to client state to DOM).

#### Scenario: A live turn that uses a tool shows the card
- **GIVEN** the gateway or AI service is available
- **WHEN** the user sends a message that makes the model use a tool
- **THEN** within 30 seconds at least one `[data-testid^="tool-call-row-"]` element SHALL appear in the message area
- **AND** its `[data-testid="tool-call-name"]` SHALL NOT be empty

#### Scenario: The check skips when the gateway is unavailable
- **GIVEN** the gateway or AI service is NOT available
- **WHEN** the live tool-call check runs
- **THEN** it SHALL skip with the annotation "Gateway unavailable"
- **AND** SHALL NOT report a failure

### Requirement: MONITOR-01 — An armed Monitor reads as an open watch, not a finished tool call

Claude Code's `Monitor` tool returns immediately — its result is the receipt of the arming (`Monitor started (task …)`), not the outcome of the watch — and the turn closes a moment later. The system SHALL render that tool call as a watch that is STILL OPEN: naming what is under watch, saying the outcome will arrive as a separate message, and dropping that claim once an outcome is attached.

> Companion requirements: `MONITOR-02` (the turn the CLI opens by itself), `MONITOR-03` (where that answer lands), `MONITOR-04` in `claude-sessions` (the session phase while a watch is armed).

#### Scenario: A Monitor invocation derives a monitor tool detail
- **GIVEN** a `Monitor` tool call whose input carries `description`, `ws.url` and `persistent: true`
- **WHEN** the tool detail is derived from the tool name and input
- **THEN** the detail type SHALL be `monitor`
- **AND** it SHALL carry the description, the websocket url and the persistent flag
- **AND** a `Monitor` armed with a `command` and no `ws` SHALL carry that command as its source instead

#### Scenario: An armed card says it is listening and that the answer arrives by itself
- **GIVEN** a Monitor card with a description and no result, rendered during a live turn
- **WHEN** the card renders
- **THEN** it SHALL state that it is listening
- **AND** it SHALL state that the outcome will arrive as a new message
- **AND** the description of what is under watch SHALL remain visible

#### Scenario: A delivered outcome closes the watch
- **GIVEN** a Monitor card whose tool result carries a delivered outcome
- **WHEN** the card renders
- **THEN** it SHALL NOT claim to be listening
- **AND** it SHALL show the outcome

#### Scenario: The pulse belongs to a live turn only
- **GIVEN** a Monitor card rendered while the turn is in flight
- **WHEN** the card renders
- **THEN** the status dot SHALL pulse
- **AND** the same card rendered with no turn in flight SHALL still state that it is listening but SHALL NOT pulse

### Requirement: MONITOR-02 — A turn the CLI opens by itself is adopted, not dropped

An armed `Monitor` does not deliver its event inside the turn that armed it: that turn ended at its `result`, and after a `result` nobody is listening to the session, so every event of the delivery fell one by one. The system SHALL recognise a turn opened with no listener, wake exactly one adoption for it, hold the events that arrive while the adoption is being set up, and deliver them in order to whoever adopts.

#### Scenario: Content with nobody listening is a turn nobody asked for
- **GIVEN** a stream line whose kind is `content` or `partial`, no stream handler is registered, and no replay is in progress
- **WHEN** the line is classified
- **THEN** it SHALL be treated as the start of a woken turn

#### Scenario: A closing line, noise and compaction do not open a turn
- **GIVEN** the same conditions but a line of kind `result`, `noise`, `compaction` or `unknown`
- **WHEN** the line is classified
- **THEN** it SHALL NOT be treated as a woken turn

#### Scenario: A live handler means the turn was asked for
- **GIVEN** a content line while a stream handler is already registered
- **WHEN** the line is classified
- **THEN** it SHALL NOT be treated as a woken turn
- **AND** the events SHALL reach the registered handler as any ordinary turn

#### Scenario: A re-adoption replay wakes nothing
- **GIVEN** a content line arriving during a replay scan (`replayMute` or `replaySilent`), which deliberately re-reads turns that already finished
- **WHEN** the line is classified
- **THEN** it SHALL NOT be treated as a woken turn, so a server restart never rewrites yesterday's answer into the chat

#### Scenario: A background agent's line opens no turn
- **GIVEN** a turn that ended with an Agent still running in the background, whose lines keep arriving with `parent_tool_use_id` and no handler registered
- **WHEN** those lines are classified, live or in the reattach scan of the broker store
- **THEN** they SHALL NOT open a woken turn, and SHALL NOT make the store tail read as a turn in flight
- **AND** the CLI's own wake, which starts on a line of the model, SHALL still be adopted, with any agent line that arrives while it is held delivered to it in order
- **AND** the session's process SHALL NOT be reaped, killed for a config change or recycled by the lifetime cap while that background work is alive (two hours without news of it presume it lost), nor reaped at boot, and SHALL stay attached so its wake is heard; a config change it could not take SHALL be applied at the next send that finds it idle

#### Scenario: The wake fires once per turn, not once per event
- **GIVEN** a session with no handler
- **WHEN** three successive assistant content events arrive
- **THEN** the wake SHALL be called exactly once for that session

#### Scenario: Events held during adoption are delivered in order
- **GIVEN** a woken turn whose adoption has not completed yet, and text, a tool use and more text arriving meanwhile
- **WHEN** a handler adopts the turn
- **THEN** all held events SHALL be delivered to it, in arrival order
- **AND** the adopted turn SHALL then close normally: its `result` reaches `onDone` and the handler is released

#### Scenario: Adopting with one's own handler already registered succeeds
- **GIVEN** an adopter that registered its stream handler just before adopting, as the route does
- **WHEN** it adopts the woken turn
- **THEN** the adoption SHALL succeed
- **AND** the held events SHALL be delivered to it exactly once

#### Scenario: Adopting a session somebody else drives, or a dead one, is refused
- **GIVEN** a woken turn whose session is already driven by another handler
- **WHEN** a second handler tries to adopt
- **THEN** the adoption SHALL be refused, the incumbent handler SHALL stay in place, and the challenger SHALL receive no events
- **AND** adopting a session whose process is no longer alive SHALL likewise be refused

#### Scenario: With no observer registered nothing breaks
- **GIVEN** no wake observer is armed at all
- **WHEN** a content event arrives on a session with no handler
- **THEN** handling SHALL NOT throw and no handler SHALL be installed

### Requirement: MONITOR-03 — The woken answer lands in chat as its own row, marked as unrequested

The answer produced by a woken turn SHALL be written to the conversation as a row of its own, carrying a banner that says the user did not ask for it and what was under watch — and a woken turn with nothing to say SHALL leave no row at all.

#### Scenario: The answer is written to its own finished row
- **GIVEN** a topic whose provider supports adoption
- **WHEN** `POST /api/chat` is called with `mode: "woken"` and the adopted turn streams text and completes
- **THEN** the response SHALL be a 200 stream
- **AND** exactly one assistant row SHALL hold that text, not marked partial

#### Scenario: The woken row does not inherit the previous turn
- **GIVEN** a conversation whose last assistant row already holds a tool call and text
- **WHEN** a woken turn is adopted and produces its own text
- **THEN** the previous row SHALL stay exactly as it was
- **AND** the new row SHALL hold only its own content, with nothing of the previous turn merged into it

#### Scenario: A woken turn with nothing to say leaves no row
- **GIVEN** a woken turn whose only output is the CLI's no-content sentinel
- **WHEN** the turn completes
- **THEN** the number of rows in the conversation SHALL be unchanged

#### Scenario: No user message is fabricated to start the turn
- **GIVEN** a woken turn adopted with an empty message list
- **WHEN** the turn completes
- **THEN** no user row SHALL exist for that session
- **AND** the provider's ordinary send path SHALL NOT be called

#### Scenario: A turn no longer adoptable leaves nothing behind, and no error banner
- **GIVEN** a session that stopped being adoptable between the wake and the call — the user wrote in the meantime, or the child died
- **WHEN** the woken request is served
- **THEN** the response SHALL still be a 200 stream, the failure travelling on the wire rather than as an HTTP code
- **AND** no partial assistant row SHALL be left for the next re-adoption to reuse
- **AND** no failure notice SHALL be written into the conversation, because the real answer is arriving on the other turn

#### Scenario: A provider that cannot adopt is refused, never redirected to a normal send
- **GIVEN** a topic bound to a provider with no adoption support
- **WHEN** `POST /api/chat` is called with `mode: "woken"`
- **THEN** the response SHALL be `501` with code `woken_unsupported`
- **AND** the conversation SHALL be left untouched

#### Scenario: The banner says where the answer came from
- **GIVEN** an assistant row whose blocks open with a `woken` block carrying a label
- **WHEN** the message renders
- **THEN** a woken banner SHALL be shown carrying that label
- **AND** the body of the answer SHALL render below it

#### Scenario: The source is the CLI's own notification, never the Monitor armed last
- **GIVEN** a turn the CLI opened by itself, whose stdout names no source (a Monitor's event prints no line: 0 of 7 events of chat 33966f4e on 30/09, CLI 2.1.285)
- **WHEN** the wake is adopted
- **THEN** its source SHALL be read from the `<task-notification>` lines the CLI wrote to its own transcript since the previous turn ended (`server/providers/claude/wake-source.ts`, the transcript found from the cwd and session id of the CLI's last `system/init`), one `woken` block per notification: a Monitor's event as `{source: "monitor", label: <its description>, text: <the event>}`, a Monitor's end as `{source: "monitor", label: <its description>, end: <how it ended>, text: <its last event>}`, a background task's report as `{source: "task", label: <its summary>}`
- **AND** a Monitor's end SHALL be recognised by the four summaries the CLI writes for it (`Monitor "<description>" stream ended`, `... script failed` and `... ended without producing output`, each possibly followed by ` (exit N)`, and `... stopped`; CLI 2.1.286), not read as a task's report: recorded with the real CLI 2.1.285, the end of a Monitor carries its last event in that same notification (`<summary>Monitor "probe-mon" stream ended</summary>` + `<event>EVT-TWO</event>`), and 7 Monitor notifications of 43 in a real chat had that shape (`server/providers/claude/wake-source.test.ts`). The stdout fallback SHALL name such an end the same way, without an event
- **AND** with no transcript line, the source SHALL be the task whose `task_notification` stdout printed before the wake, if any; otherwise the banner SHALL carry no label
- **AND** the source SHALL NOT be the description of the Monitor armed last: that guess named the wrong source on 7 wakes of 9 in the replay of 33966f4e (`server/providers/claude-code-monitor-visibility.test.ts`)
- **AND** a source SHALL name one wake only: a report or a notification already used is not read again for the next wake

#### Scenario: A Monitor's event reads as that Monitor's event
- **GIVEN** a `woken` block with `source: "monitor"`, a label and an event text
- **WHEN** the message renders
- **THEN** the banner SHALL say it is that Monitor's event (`woken.monitorEvent`), with the Monitor tool's icon, and SHALL show the event's text (`data-testid="woken-event"`)
- **AND** a `source: "monitor"` block with an `end` SHALL say that Monitor ended and how (`woken.monitorEnded`), with its last event's text
- **AND** a `source: "task"` block SHALL read as a background task's report (`woken.taskReport`), and a row with several `woken` blocks SHALL show one banner each
- **AND** the banner SHALL show live, in every window, without a reload: `stream:start` of a woken turn carries its `woken` blocks as `banners` and the placeholder opens with them, and a history answer read before the turn ended here SHALL NOT drop them from the bubble the end closed (`withServerBanners`, `client/src/hooks/reconcileMessages.ts`). Measured 01/10 on `chat-monitor-visible.spec.ts`: without both, 3 runs of 5 had the row right in the database and no banner on screen until a reload

#### Scenario: A banner with no label still declares the provenance
- **GIVEN** a `woken` block with no label
- **WHEN** the message renders
- **THEN** the banner SHALL still be shown, stating that the answer was not requested

#### Scenario: The banner appears once, and only on woken rows
- **GIVEN** an ordinary assistant message with no `woken` block
- **WHEN** it renders
- **THEN** no banner SHALL appear
- **AND** on a woken row the label SHALL appear exactly once, the banner being rendered above the bubble and skipped in the block timeline

### Requirement: BGSHELL-01 — A background shell is recognised from the CLI's own answer

`Bash(run_in_background: true)`, `BashOutput` and `KillShell` are answered by the CLI in prose and tags, not in a structured field. The system SHALL read those answers permissively and SHALL return nothing rather than guess: an unrecognised shell stays invisible, while a wrongly recognised one would aim a Stop button at something else.

> Companion requirements: `BGSHELL-03` (the live card), and in `processes`: `BGSHELL-02` (the registry) and `BGSHELL-04` (the orphan sweep).

#### Scenario: The id is read from the sentence the CLI actually writes
- **GIVEN** a background `Bash` result reading `Command running in background with ID: bash_1`
- **WHEN** the id is parsed
- **THEN** it SHALL be `bash_1`
- **AND** a JSON form carrying `shell_id` or `bash_id` SHALL be read too
- **AND** a bare `bash_42` with no label SHALL be read as a last resort

#### Scenario: No id is invented from nothing
- **GIVEN** an empty, missing or unrelated result
- **WHEN** the id is parsed
- **THEN** the result SHALL be null, on the server, and undefined in the card's own stricter parse

#### Scenario: The reported status is read, and a non-zero exit outranks the label
- **GIVEN** a `BashOutput` result carrying `<status>` and optionally `<exit_code>`
- **WHEN** the status is parsed
- **THEN** `running` and `in_progress` SHALL read as running; `killed` and `terminated` as killed; `failed` and `error` as failed
- **AND** `completed` with a non-zero exit code SHALL read as FAILED, because the code says what the label does not

#### Scenario: Silence is not a finished shell
- **GIVEN** a result that says nothing about status, or an unknown status word
- **WHEN** the status is parsed
- **THEN** the result SHALL be null, so the caller keeps what it already knew instead of inventing a completion

#### Scenario: The output shown is what the shell printed
- **GIVEN** a `BashOutput` result mixing `<status>`, `<timestamp>`, `<stdout>` and `<stderr>`
- **WHEN** the output is extracted
- **THEN** the metadata tags and their contents SHALL be gone
- **AND** both channels SHALL be unwrapped into plain lines
- **AND** a result with no tags at all SHALL pass through unchanged

#### Scenario: The three shell tools derive their own details
- **GIVEN** a `Bash` invocation with `run_in_background: true`, a `BashOutput` carrying `bash_id`, and `KillShell`/`KillBash`/`kill_shell`
- **WHEN** their tool details are derived
- **THEN** the Bash detail SHALL carry a `background` flag, absent on a foreground Bash
- **AND** the `BashOutput` detail SHALL be of type `bash_output` carrying the shell id
- **AND** all the kill spellings SHALL be of type `kill_shell` carrying the shell id

### Requirement: BGSHELL-03 — The chat card of a background shell is live, not a memory

A background shell is not a tool that finished: it is a process that stays. The card SHALL follow it in the process registry and change on its own — new output, then the exit code — without the page being reloaded, and SHALL fall back to the static transcript text when the shell cannot be identified.

#### Scenario: The card finds its own shell, never another chat's
- **GIVEN** two sessions that each named their first shell `bash_1`
- **WHEN** the card looks its shell up with its session key and id
- **THEN** it SHALL match the entry whose process key combines BOTH
- **AND** with no session key and two candidates it SHALL match nothing, preferring a mute card to another chat's output
- **AND** with a session key that matches no entry it SHALL match nothing rather than fall back to the id alone
- **AND** with no session key and a single candidate it SHALL match that one
- **AND** at equal key the running entry SHALL win over the finished one
- **AND** entries that are not shells, and a lookup with no shell id, SHALL match nothing

#### Scenario: Output arrives in the card while the page sits still
- **GIVEN** a topic whose transcript holds a background `Bash` card, and a shell alive in the registry before the chat is opened
- **WHEN** the row is opened and the registry is then moved three times with no further action on the page
- **THEN** the live status SHALL read `running`
- **AND** each new chunk of output SHALL appear in the card's tail
- **AND** the earlier output SHALL still be there: the tail accumulates rather than being replaced

#### Scenario: The card says how it ended instead of staying in progress
- **GIVEN** the same live card
- **WHEN** the shell is moved to a failed status with exit code 1
- **THEN** the live status SHALL read `ended`
- **AND** the card SHALL show the exit code

### Requirement: SUBAGENT-01 — A sub-agent's own work is logged onto the parent Task call

Sub-agent (`Task` tool) events arrive on the SAME stream as the parent, marked by `parent_tool_use_id`. The system SHALL flatten each invocation into a growing action log on the parent call — one row per child emission — rather than attributing the child's tools to the parent or dropping them.

> `CHAT-02` covers how the sub-agent CARD renders. This requirement covers what the card is fed.

#### Scenario: An unknown parent is inert
- **GIVEN** a tracker with no parent registered for a given tool-use id
- **WHEN** it is asked about that id, or child text, tool use or tool result are recorded against it
- **THEN** every call SHALL report nothing, and no state SHALL be created

#### Scenario: A registered parent captures what it spawned
- **GIVEN** a `Task` invocation carrying `subagent_type` and `description`
- **WHEN** the parent is registered
- **THEN** the snapshot SHALL carry both, with an empty action list, empty text and not finished
- **AND** registering the same id again SHALL NOT overwrite what was captured first

#### Scenario: Child text accumulates and is logged
- **GIVEN** a registered parent
- **WHEN** the sub-agent emits assistant text
- **THEN** the text SHALL be appended to the parent's accumulated text
- **AND** a `text` action SHALL be appended to the log

#### Scenario: A child tool call is summarised by its most informative input
- **GIVEN** a child tool use
- **WHEN** it is recorded
- **THEN** the action SHALL carry the tool name and a summary drawn from the input — the command, the file path, the pattern, the query, the url, the description — and an MCP tool name with no usable input SHALL fall back to its namespace
- **AND** the action SHALL start as running

#### Scenario: A child tool result patches its own action
- **GIVEN** a recorded child tool use
- **WHEN** its result arrives
- **THEN** the matching action SHALL move to success, or to error when the result is flagged as one
- **AND** the first line of the result SHALL be appended to that action's summary when there is room
- **AND** a result whose child id was never registered SHALL be a no-op

#### Scenario: The log is bounded and the snapshot is safe to hold
- **GIVEN** a sub-agent that keeps emitting
- **WHEN** the log passes 200 actions, or a summary passes 160 characters
- **THEN** the log SHALL stay bounded and the summary SHALL be truncated with an ellipsis
- **AND** a snapshot SHALL be a copy: mutating it SHALL NOT change the tracker's state

#### Scenario: Finishing, deleting and clearing
- **GIVEN** a registered parent
- **WHEN** it is finished with a final result
- **THEN** the returned snapshot SHALL be marked finished, using the final result as its text when the sub-agent produced none
- **AND** finishing an unknown parent SHALL report nothing
- **AND** deleting a parent SHALL drop its child mappings too, and clearing SHALL wipe everything

#### Scenario: The still-running parents can be listed
- **GIVEN** several registered parents
- **WHEN** the pending list is read — the keep-alive loop's only input
- **THEN** it SHALL name the registered parents that are not finished
- **AND** SHALL exclude the finished and the deleted ones
- **AND** an empty tracker SHALL yield an empty list

### Requirement: SUBAGENT-02 — A burst of sub-agent activity is coalesced, and the final state still arrives

Each sub-agent action used to trigger a deep copy, a database write and a broadcast of the WHOLE action list — quadratic in something the user sees as a list growing. Because the payload is a snapshot and the renderer collapses by call id, intermediate frames are discardable; the last one, and any finished one, are not.

#### Scenario: A burst does not produce one send per action
- **GIVEN** a sub-agent emitting fifty actions in a tight loop
- **WHEN** each one asks for an update
- **THEN** a single update SHALL leave, the rest collapsing into one queued send
- **AND** that frame SHALL carry real actions, not an empty list

#### Scenario: The last state always lands
- **GIVEN** a first burst that sends immediately and a second that is queued
- **WHEN** the coalescing window elapses
- **THEN** the last update SHALL carry the full count of actions recorded by then

#### Scenario: The snapshot is taken when the frame is sent, not when it is queued
- **GIVEN** an update queued while one action exists and four more recorded before the window elapses
- **WHEN** the queued frame leaves
- **THEN** it SHALL carry all five, so no stale state is broadcast and no skipped frame is ever copied

#### Scenario: A finished sub-agent skips the window and leaves nothing behind
- **GIVEN** a sub-agent marked finished
- **WHEN** its update is emitted
- **THEN** it SHALL be sent immediately rather than waiting for the window, carrying the finished flag
- **AND** the per-parent coalescing slot SHALL be forgotten, so no timer survives the sub-agent

### Requirement: SUBAGENT-04 — A sub-agent that exits reports its real result to the chat that delegated

A sub-agent spawned from a topic chat reports the end of each of its turns into
that conversation (SUBAGENT-11), so the chat that promised an update reaches an
end instead of hanging on a promise nobody can keep.

The report SHALL be persisted with a structured `subagent-result` block, which
the client draws as a card with i18n labels. It SHALL also carry a plain-text
content: the provider reads that text when the parent is woken (SUBAGENT-12).

The body SHALL prefer the child's own final text only when the turn
`completed`. For every other status it SHALL name the status and its reason. A
partial text SHALL be labelled as the last line seen, never presented as the
outcome.

The header SHALL name the sub-agent by the name its parent chose, and SHALL NOT
contain an emoji.

#### Scenario: The child's own words are the body
- **GIVEN** a result `completed` carrying the child's final assistant text
- **WHEN** the body is formatted
- **THEN** it SHALL be that text, trimmed

#### Scenario: No output, and the exit code says why
- **GIVEN** a result `failed` with no text, no reason and a non-zero exit code
- **WHEN** the body is formatted
- **THEN** it SHALL be an italic note naming that exit code and saying no output was recovered

#### Scenario: A failure names its reason
- **GIVEN** a result `failed` with a reason, for example an expired login or a spend limit
- **WHEN** the body is formatted
- **THEN** it SHALL be an italic note naming the failure and that reason

#### Scenario: A prompt that never arrived is not called a silent finish
- **GIVEN** a result `undelivered`
- **WHEN** the body is formatted
- **THEN** it SHALL say that the prompt never reached the sub-agent
- **AND** it SHALL NOT read "finished with no output"

#### Scenario: A stop mid-turn is marked partial
- **GIVEN** a result `stopped` or `lost` with `partial: true` and a last line of text
- **WHEN** the body is formatted
- **THEN** it SHALL say that the sub-agent was stopped, or lost, before finishing
- **AND** it SHALL quote the last line as the last line seen, not as the outcome

#### Scenario: A clean but silent finish gets the neutral note
- **GIVEN** a result `completed` whose final message holds no text
- **WHEN** the body is formatted
- **THEN** it SHALL be the neutral "finished with no output" note, not a failure

#### Scenario: The report names the sub-agent above its body
- **GIVEN** a formatted result for a sub-agent spawned with the name "dnd-audit" and later auto-renamed
- **WHEN** the chat message is composed
- **THEN** it SHALL open with a bold header naming "dnd-audit", with the body below it
- **AND** the header SHALL contain no emoji

#### Scenario: The report names the branch when the child had one
- **GIVEN** a result for a sub-agent that ran in a worktree of its own (WORKTREE-14)
- **WHEN** the chat message is composed
- **THEN** a closing line SHALL name that branch and how to read its commits
- **AND** a result with no branch SHALL have no branch line

### Requirement: SUBAGENT-05 — The child's real transcript is found, not the one it was assigned

A sub-agent spawned as its own CLI does not honour the session id pre-assigned to it: it mints its own and writes the transcript under THAT name, so a read keyed by the assigned id finds no file and the parent is woken with an empty body. While the child's process lives, the system SHALL take the id its CLI reports for that process (`~/.claude/sessions/<pid>.json`); otherwise it SHALL find the child's transcript by content. It SHALL prefer finding none to finding the parent's, and two sessions SHALL never hold one conversation: on 08/11 four pairs of siblings did, and a resume of one opened the other's work.

#### Scenario: Siblings briefed with the same opening each keep their own conversation
- **GIVEN** two children of one chat spawned together in one directory, their prompts sharing an opening longer than the fingerprint, the second taking its prompt only at the Enter retry
- **WHEN** both prompts have landed
- **THEN** each child's sub-agent row and terminal row SHALL hold the conversation its own CLI process reports, not its sibling's
- **AND** the second child's prompt SHALL be submitted, not taken as delivered because the sibling's transcript holds the same opening

#### Scenario: A conversation another session holds is never adopted by content
- **GIVEN** a transcript held by another session, live or in a sub-agent row
- **WHEN** it is the newest content match, or the single recent file, for a child the CLI says nothing about
- **THEN** it SHALL be skipped: the next match is returned, or nothing

#### Scenario: The child is told apart from a parent sharing its working directory
- **GIVEN** a project directory holding both the parent's transcript, actively appended, and the child's
- **WHEN** the child's transcript is looked up by its working directory and the opening snippet of its spawn prompt
- **THEN** the child's own session id SHALL be returned, not the parent's newer file

#### Scenario: An isolated working directory needs no content match
- **GIVEN** a single recent transcript in a directory with no parent or sibling to confuse
- **WHEN** the lookup runs
- **THEN** that transcript SHALL be returned even without a content match
- **AND** with two or more recent files and no content match, nothing SHALL be returned rather than the parent's

#### Scenario: Time and working directory bound the match
- **GIVEN** a transcript older than the spawn beyond the tolerated skew
- **WHEN** the lookup runs
- **THEN** it SHALL be ignored
- **AND** a file stamped just before the spawn SHALL still be accepted, small negative clock skew being tolerated
- **AND** a content match whose recorded working directory differs from the spawn's SHALL be rejected

#### Scenario: A missing project directory is not an error
- **GIVEN** a project directory that does not exist
- **WHEN** the lookup runs
- **THEN** it SHALL return nothing

#### Scenario: The prompt fingerprint is stable
- **GIVEN** a spawn prompt with irregular whitespace and mixed case
- **WHEN** its snippet is normalised
- **THEN** whitespace SHALL be collapsed, the text lowercased and truncated to the fixed length the matcher compares against

### Requirement: SUBAGENT-06 — Each sub-agent completion is delivered to the parent chat exactly once

Gateway-side sub-agents announce their completion inside the PARENT session's transcript. The system SHALL watch that file incrementally and deliver each completion once — surviving a half-written line, a truncation, a rotation and a repeated announcement — and SHALL stop watching a session after its window elapses.

#### Scenario: The watch starts at the end of the file
- **GIVEN** a transcript that already holds a completion event
- **WHEN** the session starts being watched and a poll runs
- **THEN** nothing SHALL be delivered: history is not re-delivered

#### Scenario: A completion written after the watch began is delivered
- **GIVEN** a watched session
- **WHEN** a completion event is appended and a poll runs
- **THEN** one message SHALL be appended to that session carrying the child's result and its task
- **AND** the topic's unread count SHALL be bumped

#### Scenario: What has been read is not read again
- **GIVEN** a completion already delivered
- **WHEN** a second poll runs with nothing new
- **THEN** nothing further SHALL be delivered
- **AND** the SAME completion announced twice SHALL be delivered once, deduplicated by the child's session key

#### Scenario: A half-written last line is rewound
- **GIVEN** a poll that catches the last line mid-write
- **WHEN** the line is later completed
- **THEN** the delivery SHALL happen then, and not before

#### Scenario: Truncation and rotation restart the cursor
- **GIVEN** a transcript that shrinks below the cursor, or is replaced by a new file
- **WHEN** the next poll runs
- **THEN** reading SHALL restart from the beginning of the file rather than from a cursor that no longer means anything

#### Scenario: Lines that are not completions are ignored quietly
- **GIVEN** ordinary transcript lines
- **WHEN** a poll runs
- **THEN** nothing SHALL be delivered and no error SHALL be raised

#### Scenario: The watch is bounded and not duplicated
- **GIVEN** a watched session
- **WHEN** its watch window elapses
- **THEN** the session SHALL stop being watched
- **AND** asking to watch the same session twice SHALL NOT watch it twice

#### Scenario: The child's text is extracted from whatever shape it arrives in
- **GIVEN** a completion whose content is a plain string, or a list of blocks of which only some are text
- **WHEN** the text is extracted
- **THEN** a string SHALL pass through, a block list SHALL yield only its text blocks concatenated
- **AND** any other shape SHALL yield an empty string rather than throwing

### Requirement: SUBAGENT-07 — A sub-agent's exit report is its own row and does not swallow the live turn

The report SHALL be durable the moment it exists: it is written at once on the
child's `subagents` row (`pending_results`), so a restart while the parent's
turn is still open re-sends it instead of losing it. It reaches the parent chat
when that turn has ended, as the row of the wake (SUBAGENT-12), and the copy on
the child's row is dropped only once the chat holds it. A report that cannot
wake the parent is written as an ordinary assistant row at once, as before.

Whatever its role, the report's row is a NEW row: the open turn writes its own
row by id, so the report never takes over the live bubble. The client SHALL
place it by identity — the id announced when the turn started — and never by
position, so the rest of the answer keeps landing in its own bubble.

> Changed by the implementation: the requirement used to say the report row
> is in the database BEFORE the turn closes. With choice 3 the row is the
> wake's `user` row, which must not cut into an open turn (SUBAGENT-12), so
> what is persisted at once is the result on the child's row, and the chat
> row follows the turn's end.

#### Scenario: The report lands beside the live turn, which keeps filling
- **GIVEN** a turn that announced its id and has already streamed part of its text
- **WHEN** a persisted assistant message with a DIFFERENT id arrives
- **THEN** it SHALL appear as a second bubble, the live one keeping the text it already had
- **AND** the deltas that follow SHALL land in the live bubble, not appended to the report

#### Scenario: The row that CLOSES the turn merges into the live bubble
- **GIVEN** a window that received the turn's start but no content deltas — the case of a window not subscribed to the topic
- **WHEN** a persisted assistant message arrives carrying the turn's OWN id
- **THEN** it SHALL merge into the existing bubble, which SHALL then hold the full text
- **AND** exactly one assistant bubble SHALL exist, bearing that id

#### Scenario: A truncated preview does not shorten what the window already has
- **GIVEN** a bubble filled from the catch-up frame with the whole text of the turn
- **WHEN** a persisted message for that same id arrives carrying a shorter preview
- **THEN** the text already displayed SHALL NOT be shortened

#### Scenario: A report delivered under the parent's open turn is written at once and outlives that turn
- **GIVEN** a parent turn still streaming, from which the parent stops its child
- **WHEN** the child's end is reported
- **THEN** the result SHALL be on the child's `subagents` row before the turn closes
- **AND** no chat row SHALL be written while the turn is open
- **AND** when the turn ends, the wake's row SHALL carry the result, and the turn's row SHALL hold the turn's text

### Requirement: SUBSTRIP-01 — A chat's sub-agent stays in its strip while it runs, and is marked ended when it ends

A sub-agent spawned by a chat (a terminal session whose `parentSessionKey` is that chat's sessionKey) SHALL keep its row in the chat's sub-agent strip for as long as its session is live, whatever is sent in the parent chat or typed into the sub-agent's terminal pane. When its session leaves the live roster (the process exits, is stopped or crashes), or its turn is over, the row SHALL stay, marked ended with the "done" check, for 60 seconds from that end and then leave, or sooner when the user dismisses it or closes its terminal tab; a reload within that minute SHALL show it again for what remains of it (chat-live-work: on 07/10 three sub-agents ended hours before filled the strip of a chat whose real work was a command nobody could see). A CLI sub-agent ends when its turn is reported, not when its idle session is retired 15 minutes later. The strip SHALL list the chat's native sub-agents and its running processes too (`GET /api/topics/:id/live-work`); a process row SHALL carry its own Stop and, when its end will wake the chat, say so (BGVIS-07/08). The sub-agent's top-level terminal tab SHALL stay open while that row does; inside a project window its tab SHALL close when its session ends (SUBSTRIP-01g). A sub-agent resumed from its pane SHALL be listed live again.

#### Scenario: A message in the parent chat does not take the sub-agent away
- **GIVEN** a chat with a live sub-agent listed in its strip and its terminal pane open
- **WHEN** the user sends a message in the chat
- **THEN** the strip row and the terminal pane SHALL still be there

#### Scenario: The sub-agent ends and is marked, not lost
- **GIVEN** a chat whose only sub-agent is live
- **WHEN** the sub-agent's process ends
- **THEN** the strip SHALL still show its row, marked ended
- **AND** after a reload within the minute the ended row SHALL still be there, and 60 seconds after the end it SHALL be gone

Below 768px a row in the chat's column (not in the work sheet, where what an agent does stays under its name: CHAT-WORK-01) SHALL be its name, on up to two lines, and for a sub-agent the time left (or how far over it is, or that it stands still) in the text's own colour; its last line, its context and the line of its estimate SHALL NOT be in the row. What the row drops SHALL be read in what it opens: the sub-agent's chat or terminal; under a command, its address, «Open», «Stop», what its end does and the log. From 768px up the row does not change.

#### Scenario: On the phone the name has the row
- **GIVEN** a 375px screen and a chat whose column lists a sub-agent and a command with long names
- **THEN** each name SHALL take up to two lines and most of the row, with no last line and no context beside it
- **AND** «Stop» SHALL be under the command's row once it is opened

### Requirement: SUBSTRIP-01b — Closing an ended sub-agent's tab takes its row away

Closing the terminal tab of an ended sub-agent SHALL remove its row from the chat's strip, by any close gesture (the tab's close button, the keyboard shortcut, the context menu, the sidebar, a tab inside a project), and the row SHALL NOT come back after a reload.

#### Scenario: The tab bar's close button dismisses the ended row
- **GIVEN** a chat whose sub-agent has ended and whose terminal pane is still open
- **WHEN** the user closes that terminal tab from the tab bar
- **THEN** the strip SHALL no longer show its row, also after a reload

### Requirement: SUBSTRIP-01c — Closing a live sub-agent's tab does not leave an ended row

Closing the terminal tab of a sub-agent that is still live SHALL remove its row, and the retirement of its session that follows SHALL NOT bring the row back marked ended. A dismissed sub-agent that is later resumed SHALL be listed again, and recorded as ended if it then ends.

#### Scenario: The retired session is not recorded as ended
- **GIVEN** a chat with a live sub-agent whose terminal pane is open
- **WHEN** the user closes that terminal tab and the server retires the session
- **THEN** the strip SHALL not show a row for it, also after a reload

### Requirement: SUBSTRIP-01e — A sub-agent's tab closed inside a project leaves no ended row

The close of a terminal tab inside a project window SHALL dismiss the sub-agent's row like a top-level close does (SUBSTRIP-01c): the session the project retires after its undo window SHALL NOT bring the row back marked ended.

#### Scenario: The tab closed inside a project, retired after the undo window
- **GIVEN** a project's chat whose live sub-agent's terminal pane is open in the project window
- **WHEN** the user closes that terminal tab from the project's tab bar and the session is retired once the undo window is over
- **THEN** the strip SHALL not show a row for it, also after a reload

### Requirement: SUBSTRIP-01f — Cmd+W on a sub-agent's tab takes its row away

In the desktop shell, closing the focused terminal tab of an ended sub-agent with Cmd+W SHALL remove its row from the chat's strip, as the tab's close button does (SUBSTRIP-01b).

#### Scenario: The keyboard shortcut dismisses the ended row
- **GIVEN** a chat whose sub-agent has ended and whose terminal tab is the focused one, in the desktop shell
- **WHEN** the user presses Cmd+W
- **THEN** the tab SHALL close and the strip SHALL no longer show its row, also after a reload

### Requirement: SUBSTRIP-01g — Inside a project, a sub-agent's tab closes when it ends

Inside a project window, the terminal tab of a chat's sub-agent SHALL close when its session ends, whether the parent stopped it (session deleted) or it was retired (session parked `dormant`), and SHALL NOT come back after a reload; the chat's strip SHALL keep its row marked ended (SUBSTRIP-01). A retired sub-agent's parked session SHALL NOT be listed by `GET /api/terminal/sessions/dormant`: it is resumed by its parent (`send_to_agent`, on the Topics engine), not revived from a tab as a Claude Code CLI. Before (04/10), a project kept the tabs of eight finished Claude Code sub-agents open, and opening one revived the CLI.

#### Scenario: The parent stops the sub-agent whose tab is open in the project
- **GIVEN** a project's chat whose sub-agent's terminal tab is open in the project window
- **WHEN** the parent stops the sub-agent
- **THEN** the tab SHALL close, also after a reload
- **AND** the strip SHALL show the row marked ended

#### Scenario: A retired sub-agent's tab
- **GIVEN** a project's chat whose sub-agent retired after its idle window, its session parked
- **WHEN** the project window reconciles its tabs, also at the next launch
- **THEN** the sub-agent's tab SHALL be closed

### Requirement: SUBSTRIP-01h — A stopped sub-agent's top-level tab stays open

A top-level terminal tab of a chat's sub-agent SHALL NOT be closed by the end of its session, also when the end deletes the session instead of parking it: it SHALL stay open, also across a reload, while the chat's strip shows the sub-agent's row marked ended.

#### Scenario: The parent stops the sub-agent whose tab is open
- **GIVEN** a chat whose sub-agent's terminal tab is open as a top-level tab
- **WHEN** the parent stops the sub-agent, which deletes its session instead of parking it
- **THEN** the tab SHALL stay open while the strip shows the row marked ended, also after a reload

### Requirement: SUBSTRIP-01i — A sub-agent stopped while the app is closed has no project tab at the next launch

Inside a project window, the terminal tab of a chat's sub-agent whose session ended while no page of the app was open SHALL be closed at the next launch, with the chat's strip showing its row marked ended (SUBSTRIP-01g), also when the roster answers after the parked-sessions list.

#### Scenario: The parent stops the sub-agent while the app is closed
- **GIVEN** a project's chat whose live sub-agent's terminal tab is open in the project window
- **WHEN** the app is closed, the parent stops the sub-agent, and the app is opened again
- **THEN** the tab SHALL be closed and the strip SHALL show the row marked ended, also after a further reload

### Requirement: SUBSTRIP-01d — A dismissal holds in every window of the browser

The ended rows and the dismissals SHALL be shared by every window of the same browser: a row dismissed in one window SHALL disappear from the others, and no window SHALL bring it back by writing its own older copy.

#### Scenario: Two windows dismiss one row each
- **GIVEN** two windows of the same browser showing the chat's ended sub-agents
- **WHEN** one window dismisses a row and the other then dismisses another
- **THEN** the first row SHALL disappear from the other window too, and neither row SHALL come back after a reload

### Requirement: SUBSTRIP-02 — A command's row opens its live log under itself, as an accordion

A click on a command's row of the strip SHALL open that command's live log in
the strip, UNDER the row: the same tail the card of the tool call that started
it shows (`ProcessTail`, `LiveShellTail`, `useLaunchedProcess`, from the process
registry: running, then its exit and its last lines), with the row's Open and
Stop. The log SHALL read as the row's own content: indented under the row's
name, on the open row's surface, with no box of its own. It SHALL scroll back,
inside a box of at most 18rem, to the first line the registry still has; it
starts at its end and follows new lines, and a reader who goes up in it stays
there while lines arrive, until they come back to the end. A wheel over a log
that scrolls stays in the log: the transcript does not move and keeps its
follow. A second click on the row SHALL close it, and at most one row SHALL be
open at a time. The transcript SHALL NOT go to the card that started the
command, which stays as it was. The row stays under the pointer, open and shut,
and neither the panel nor the chat scrolls. Closed, no empty room SHALL be left
below the strip. A command that ends with its log open SHALL
keep its row, in its place and without Open and Stop, until the log is closed;
its own Stop closes the log, and the row leaves as before. The card of a
`run_command` / `run_script` in the transcript keeps the same live log under
its answer. The alarm clock on a row whose end wakes the chat SHALL be a sign,
not a control: part of the row's label, without a role of a control, a focus or
a hover of its own, its tooltip saying what it means (`chat.background.wakes`),
and describing the row's button for a screen reader.
(chat-strips-in-transcript, 08/10: «si apre un nuovo accordion sopra invece di
sfruttare quello già dell'agente», then «i server si stanno aprendo dove si sono
aperti. In realtà si devono aprire direttamente dal pannellino a fondo chat, ad
accordion»; then, on the accordion: «si sta aprendo sopra e non sotto», «non si
capisce che è di quella riga, sembra un terminale», «non ha lo scroll per
andare alle cose precedenti», «forse non è un tasto», «quando apro e poi chiudo,
resta scrollata».) A sub-agent's row keeps opening its chat or its terminal.

#### Scenario: the row opens its live log under itself
- **GIVEN** a turn that started a ticking command with `run_command` and then pushed its card out of sight, the reader at the bottom
- **WHEN** the person clicks the command's row in the strip
- **THEN** the row is open with its live log under it, moving and in sight; the row, the panel and the transcript stay where they were
- **AND** the log is indented under the row, has no background of its own and sits on the open row's surface
- **AND** the card that started the command is still closed and out of sight

#### Scenario: the log scrolls back to its first line
- **GIVEN** a command's row open, its log longer than its box and following its end
- **WHEN** the reader wheels up inside the log
- **THEN** the log shows the command's first line, and new lines leave it there
- **AND** the transcript has not moved and still follows its end: a new command's row arrives in sight
- **WHEN** the reader wheels back to the log's end
- **THEN** the log follows its new lines again

#### Scenario: one log at a time, and a second click closes it
- **GIVEN** a command's row open
- **WHEN** the person clicks another command's row
- **THEN** that row opens with its log under it, and the first one closes
- **WHEN** the person clicks it again
- **THEN** its log closes and no row is open

#### Scenario: closed, the view is back where it was
- **GIVEN** the reader at the bottom
- **WHEN** the person opens a command's log and closes it
- **THEN** the transcript is at the same place within 1 px, the row at the same height, the reader at the bottom
- **GIVEN** the reader went up the transcript while the log was open
- **WHEN** the person closes it
- **THEN** the view is back at the bottom it was opened from, with no empty room below the strip
- **GIVEN** a reader further up
- **WHEN** the person opens a command's log and closes it
- **THEN** the row stays where it was while open and once closed, and so does the transcript, within 1 px

#### Scenario: the alarm clock is a sign
- **GIVEN** the row of a command whose end wakes the chat
- **THEN** its alarm clock is inside the row's button, not a button itself, cannot take the focus, has no hand cursor and no hover of its own
- **AND** hovering it shows the tooltip «When this command ends, the chat wakes up and carries on by itself», which also describes the row's button

#### Scenario: a command that ends with its log open
- **GIVEN** a command's row open
- **WHEN** the command ends and its wake makes the chat write again
- **THEN** the row stays open, says how the command ended with its last lines, and has no Stop; a reader at the bottom stays there
- **WHEN** the person clicks the row
- **THEN** the log closes and the row leaves

### Requirement: TODO-01 — The session's latest todo list is the plan shown at the end of the transcript

The system SHALL keep the most recent todo list written by the agent
(`TodoWrite`) available as a snapshot of the current plan: the items, how many
are completed, how many there are, and which one is in progress. "Most recent"
SHALL be read newest-first across the transcript AND newest-first within a single
message, since one message can carry several writes. A session with no todo, and
a latest list that is EMPTY, SHALL both pin nothing — an empty checklist is not a
plan worth showing.

#### Scenario: A session with no todo pins nothing
- **GIVEN** an empty transcript, or one containing only user messages
- **WHEN** the latest todo is selected
- **THEN** nothing SHALL be pinned

#### Scenario: The most recent write wins, with its counts and its active item
- **GIVEN** two todo writes in the transcript, the second listing three items of which one is completed and one in progress
- **WHEN** the latest todo is selected
- **THEN** the snapshot SHALL report three items and one completed
- **AND** the item in progress SHALL be the active one, carrying its active wording

#### Scenario: Within one message the newest call wins
- **GIVEN** a single assistant message carrying two todo writes
- **WHEN** the latest todo is selected
- **THEN** the snapshot SHALL be the second write's list

#### Scenario: An empty latest list pins nothing
- **GIVEN** the most recent todo write carrying no items
- **WHEN** the latest todo is selected
- **THEN** nothing SHALL be pinned, rather than an empty strip

#### Scenario: Tool calls that are not todos are ignored
- **GIVEN** a transcript whose only tool call is an ordinary shell command
- **WHEN** the latest todo is selected
- **THEN** nothing SHALL be pinned

### Requirement: TODO-02 — What counts as a todo, when the server's own label disagrees

A tool call SHALL be treated as carrying a todo when the server's typed detail
says so — whatever the tool is called, since a provider may name it anything — or
when its NAME is one of the names known to produce a todo. When the server's
detail is present but MALFORMED, the system SHALL fall back to deriving the
detail from the name, so a schema drift does not silently remove the plan while
the transcript still draws its card. A well-formed detail of a different type
SHALL remain authoritative and SHALL pin nothing. The list of todo-bearing names
and the deriver that recognises them SHALL agree in both directions: every listed
name SHALL actually produce a todo, and no unlisted name SHALL.

#### Scenario: The server's label wins over the name
- **GIVEN** a tool call named after something else, carrying a well-formed detail of type todo
- **WHEN** the latest todo is selected
- **THEN** the detail's items SHALL be pinned

#### Scenario: A malformed detail falls back to the name
- **GIVEN** a todo-named call whose detail fails validation — a wrong shape, or a type that does not exist
- **WHEN** the latest todo is selected
- **THEN** the list SHALL be rebuilt from the call's name and arguments
- **AND** the active item's wording SHALL be preserved

#### Scenario: A valid detail of another type stays the truth
- **GIVEN** a todo-named call carrying a well-formed detail of a different type
- **WHEN** the latest todo is selected
- **THEN** nothing SHALL be pinned

#### Scenario: Every name in the list really produces a todo
- **GIVEN** each name in the set of todo-bearing tool names, with plausible arguments
- **WHEN** the latest todo is selected for each
- **THEN** each SHALL produce a list
- **AND** the same SHALL hold for the CamelCase spellings the CLI writes

#### Scenario: A name outside the list produces nothing, in either direction
- **GIVEN** a corpus of plausible tool names, listed and unlisted
- **WHEN** the detail is derived for each
- **THEN** a name outside the list SHALL not be pinned
- **AND** any name whose derivation DOES yield a todo SHALL be in the list

### Requirement: TODO-03 — Selecting the plan is cheap and stable across streaming frames

The selection runs on every streaming frame over the whole transcript, so it
SHALL NOT validate a tool call's detail unless that call could carry a todo, and
it SHALL reuse the previous answer for the unchanged prefix of the transcript,
rescanning only the tail. When the answer has not changed it SHALL be the SAME
value as before, so the pinned strip does not repaint token by token. A change in
the PREFIX SHALL invalidate the reuse rather than return a stale answer.

#### Scenario: Without a todo, nothing is parsed
- **GIVEN** a transcript whose tool calls are all non-todo
- **WHEN** the latest todo is selected
- **THEN** nothing SHALL be pinned
- **AND** no call's arguments SHALL have been read

#### Scenario: An unchanged prefix yields the identical answer
- **GIVEN** a transcript already selected once, extended with a message carrying nothing
- **WHEN** the latest todo is selected again
- **THEN** the result SHALL be the very same value as before

#### Scenario: A newer todo in the tail beats one in the prefix
- **GIVEN** a transcript already selected, extended with a new todo write
- **WHEN** the latest todo is selected again
- **THEN** the snapshot SHALL be the new list

#### Scenario: Changing the head does not return a stale answer
- **GIVEN** a transcript whose head is replaced so that the todo it carried is gone
- **WHEN** the latest todo is selected
- **THEN** the transcript SHALL be rescanned and nothing SHALL be pinned

### Requirement: THINK-01 — Reasoning travels on its own channel, never inside the reply

Providers that emit extended thinking SHALL deliver it through the reasoning
channel and SHALL NOT let it reach the assistant's transcript text. The two are
different things: the reply is what the model said, the reasoning is how it got
there, and merging them puts the model's scratchpad in the middle of its answer.

#### Scenario: Thinking reaches the reasoning channel and not the reply
- **GIVEN** a turn whose stream carries a thinking block before the reply
- **WHEN** the turn is consumed
- **THEN** the thinking SHALL be delivered as a reasoning delta
- **AND** it SHALL NOT appear in the turn's text

### Requirement: THINK-02 — Only the assistant's own reasoning counts

Reasoning SHALL be surfaced only from the assistant's own events. A thinking
block appearing in an event the CLI INJECTS on the user's side is not the model
reasoning, and SHALL be discarded rather than shown.

#### Scenario: Injected thinking is discarded, the assistant's is kept
- **GIVEN** a thinking block inside an injected user event, followed by a thinking block inside an assistant event
- **WHEN** both are consumed
- **THEN** only the assistant's SHALL be delivered as reasoning

### Requirement: THINK-03 — A thinking block sent back to the API carries only what its type admits

When a turn's blocks are returned to the API, a thinking block SHALL be rebuilt
by CONSTRUCTION from the fields that type admits — its text and, when there is
one, its signature — rather than passed through with the scaffolding the streamer
added to accumulate deltas. A missing signature SHALL NOT be sent as an empty
one: an empty signature is a wrong signature, not an absent one. A redacted
thinking block SHALL carry only its encrypted body. Text and tool-use blocks
SHALL keep passing through whole.

#### Scenario: The thinking block loses the scaffolding and keeps the signature
- **GIVEN** a thinking block as the streamer builds it, carrying accumulation scaffolding alongside its text and signature
- **WHEN** it is prepared for the API
- **THEN** it SHALL contain exactly its type, its text and its signature
- **AND** the scaffolding fields the API rejects SHALL be absent

#### Scenario: A missing signature is not invented empty
- **GIVEN** a thinking block with no signature
- **WHEN** it is prepared for the API
- **THEN** the signature field SHALL be absent, not empty

#### Scenario: A redacted block carries only its encrypted body
- **GIVEN** a redacted thinking block
- **WHEN** it is prepared for the API
- **THEN** it SHALL carry its type and its encrypted data and nothing else

#### Scenario: Text and tool-use blocks are unaffected
- **GIVEN** a text block and a tool-use block from the same turn
- **WHEN** they are prepared for the API
- **THEN** each SHALL keep its own fields intact

### Requirement: THINK-04 — Reasoning stored on a message renders as its own row in the transcript

An assistant message that carries reasoning SHALL render it as a dedicated row
inside the message's content, named as reasoning for assistive technology,
distinct from the tool rows and from the prose. Reasoning persisted with the message SHALL survive to the
rendered transcript, so reopening a chat shows the same stack as watching it
stream.

#### Scenario: A stored message with reasoning shows a reasoning row
- **GIVEN** an assistant message persisted with reasoning text, two tool calls, prose and footer metadata
- **WHEN** the topic is opened and the message renders
- **THEN** a reasoning row SHALL be visible inside that message's content
- **AND** its accessible name SHALL say it is reasoning

### Requirement: THINK-07 — The reasoning stays on screen, during and after the turn

Reasoning SHALL be drawn as plain muted text, with no header, no icon, no count,
no side rule and no height cap, while the model thinks and after: when the next
block starts, when the turn ends, and when a finished turn is read again from
history. While it is being written a work indicator SHALL follow the text. When
the text is shown translated, «Original» SHALL be reachable from the message
menu (and, in a task card, above the reply).

A finished turn SHALL fold only its runs of two or more tool calls that precede
the answer, each into one closed row where the run happened. Texts and reasoning
SHALL stay in sight, in the order they were written.

The head of the turn (agent, model, duration of the whole turn, outcome) SHALL
be said once, on its first closed row; every other row SHALL say its own
commands alone (CHAT-USAB-01).

#### Scenario: One head for many rows
- **GIVEN** a finished turn with a model, a duration and two or more closed rows
- **WHEN** it is read
- **THEN** agent, model, turn duration and outcome SHALL appear on the first row only

A translation that changes the height of a reasoning starting above the screen
SHALL NOT move the text being read below it.

#### Scenario: A translation lands above the reader
- **GIVEN** a long reasoning that starts above the screen, with the answer below it
- **WHEN** its translation arrives and is taller than the original
- **THEN** the line of the answer on screen stays where it was

#### Scenario: The reasoning is still open once the answer has started
- **GIVEN** an assistant message whose reasoning block is followed by the answer
- **WHEN** it renders, live or finished
- **THEN** the reasoning body SHALL be drawn

#### Scenario: Plain text, whole
- **GIVEN** a long reasoning block
- **WHEN** it renders
- **THEN** it SHALL show no header, icon or rule, and SHALL have no maximum height

#### Scenario: A folded finished turn folds the commands alone
- **GIVEN** a finished turn with reasoning, commentary, runs of tools and a final answer
- **WHEN** the turn folds
- **THEN** reasoning and texts SHALL stay shown, in their order
- **AND** each run of two or more calls SHALL be one closed row in its place

### Requirement: CHAT-AGENTMSG-01 — A message written by an agent is drawn with its markdown

A `user` row written by an agent (`send_chat_message`, `send_to_agent`, an agent
credential) SHALL be persisted with an `agent-message` mark, and the chat SHALL
draw its text as markdown, like an answer, not as the person's raw text. The
text a sub-agent reports at the end of its turn SHALL be drawn as markdown too.
Both SHALL be drawn in the form of CHAT-AGENTMSG-03.

#### Scenario: An agent's message is stored with its mark
- **GIVEN** a chat message posted with `fromAgent: true`
- **WHEN** the row is written
- **THEN** it SHALL carry an `agent-message` block

#### Scenario: An agent's message renders its markdown
- **GIVEN** a `user` row with an `agent-message` block and a markdown list
- **WHEN** the chat draws it
- **THEN** the list SHALL be rendered as a list, not as raw text

### Requirement: CHAT-LIVEBAR-01 — The status of a running turn is always in sight

While a turn runs, what it does and for how long SHALL be on screen without
hovering, wherever the reader is: in the panel over the composer and nowhere
else (CHAT-WORK-02). The transcript SHALL keep, empty, the place of the row the
finished message will have, so the end of the turn moves nothing.

#### Scenario: Scrolled away from the running turn
- **GIVEN** a running turn and a reader further up the conversation
- **WHEN** the chat renders
- **THEN** the panel over the composer SHALL say what the turn does, with its timer
- **AND** nothing else on screen SHALL say it

### Requirement: CHAT-QUEUE-01 — La coda del turno è durevole, la drena UNA finestra sola, e uno stop non fa partire niente

Quando si scrive mentre un turno è in corso, il messaggio SHALL entrare in una
CODA DUREVOLE, che sopravvive alla chiusura della finestra e conserva le opzioni
con cui è stato scritto.

Il vuoto NON SHALL entrare in coda. Svuotare la coda SHALL rimuovere anche la
sua chiave: un contenitore vuoto lasciato a marcire su disco è indistinguibile
da una coda che nessuno ha mai usato. Correggere e togliere SHALL agire per
IDENTIFICATIVO, non per posizione — l'unica cosa che non cambia sotto i piedi
mentre la coda si svuota.

**Una sola finestra SHALL drenare la coda.** La seconda SHALL trovare la
prenotazione e tirarsi indietro. La prenotazione SHALL SCADERE, o una finestra
morta la terrebbe per sempre; e rilasciarla SHALL permettere alla stessa
finestra di riprendere subito. Su una coda vuota NON SHALL essere lasciato
nessun lucchetto appeso.

La coda SHALL partire TUTTA INSIEME, in un batch, nell'ordine in cui è stata
scritta — non un messaggio per turno. Opzioni diverse SHALL spezzare il batch, e
il resto SHALL partire al turno dopo; opzioni assenti e opzioni vuote SHALL
valere lo stesso e NON SHALL spezzare niente.

Una testa estratta che non parte SHALL tornare in TESTA, mai in fondo: chi era
dietro NON SHALL scavalcarla. Rimetterla due volte NON SHALL duplicarla, e
l'intero batch SHALL tornare in coda nel proprio ordine.

Il FRENO SHALL essere durevole e visibile alle altre finestre. Svuotare la coda
SHALL spegnerlo; togliere a mano l'ULTIMA riga SHALL spegnerlo, toglierne una di
mezzo NO. Uno stop NON SHALL mai far PARTIRE ciò che è in coda.

Un formato di coda più vecchio NON SHALL evaporare al primo caricamento del
codice nuovo: SHALL essere adottato, e la vecchia chiave SHALL sparire dopo
l'adozione. Un contenuto illeggibile SHALL dare una coda VUOTA, mai un errore.

Ciò che la persona ha scritto SHALL vincere sulle copie che si possono
riscaricare. Se la coda, un messaggio non consegnato o una bozza non entrano
nello spazio del browser, SHALL uscire le copie delle board (`board-rows-cache:*`)
e poi quelle dei messaggi (`messages-cache-*`), e la scrittura SHALL essere
ritentata una volta. Nessun altro dato SHALL essere tolto. Le copie delle board
SHALL stare tutte insieme entro 400.000 caratteri, con quelle usate per ultime.

Una coda che non si salva SHALL restare intera in memoria, e l'avviso SHALL
restare acceso finché è così. La scrittura SHALL essere ritentata da sola, e
quando riesce l'avviso SHALL spegnersi senza aspettare un altro messaggio.

#### Scenario: lo spazio è pieno di copie
- **GIVEN** uno spazio del browser pieno di copie di board e di messaggi
- **WHEN** un messaggio entra in coda
- **THEN** SHALL essere salvato, e l'avviso NON SHALL accendersi

#### Scenario: lo spazio è pieno di dati che non si possono togliere
- **GIVEN** uno spazio pieno di bozze, impostazioni e cronologia
- **WHEN** due messaggi entrano in coda
- **THEN** l'avviso SHALL restare, i due messaggi SHALL restare in coda e nessun altro dato SHALL sparire
- **AND** quando lo spazio torna, la coda SHALL salvarsi e l'avviso SHALL spegnersi da solo

#### Scenario: due finestre, una coda
- **GIVEN** una finestra che ha preso la prenotazione
- **THEN** la seconda NON SHALL drenare la stessa testa

#### Scenario: il turno non parte
- **GIVEN** un batch estratto e un invio rifiutato
- **THEN** SHALL tornare in testa nel proprio ordine

### Requirement: CHAT-QUEUE-02 — Il corpo di un invio non cresce con la conversazione, e il messaggio viaggia UNA volta

Il messaggio che si sta inviando SHALL essere l'ULTIMO elemento del corpo della
richiesta, e SHALL comparirvi UNA volta sola. È strutturale e non cosmetico: lo
stato locale contiene già quel messaggio quando il corpo viene costruito, e
riappenderlo lo faceva rientrare anche nella storia sul ramo che la ricostruisce
dal corpo.

Il peso del corpo NON SHALL crescere con la lunghezza della conversazione: SHALL
essere limitato a una coda di dimensione dichiarata. Su una chat legata a un
topic il server legge comunque solo l'ultimo elemento e ricostruisce la storia
dal proprio archivio — mandare l'intero trascritto a ogni turno è banda spesa
per essere buttata.

#### Scenario: un trascritto lungo
- **GIVEN** una conversazione di cento turni con risposte lunghe
- **THEN** il corpo della richiesta SHALL restare entro il budget dichiarato

### Requirement: CHAT-FOCUS-01 — Una risposta non richiesta va a UNA chat sola, e con una sola chat aperta è quella

Quando arriva qualcosa che nessuna chat ha chiesto, il sistema SHALL sceglierne
UNA come destinataria, e SHALL essere l'ULTIMA usata.

Con una chat sola aperta SHALL essere quella, anche se non ha MAI ricevuto il
fuoco: pretendere un fuoco esplicito significherebbe perdere il messaggio nel
caso più comune di tutti.

#### Scenario: una sola chat, mai messa a fuoco
- **GIVEN** una sola chat registrata e nessun fuoco mai dato
- **THEN** SHALL essere lei la destinataria

### Requirement: CHAT-COMPACT-01 — La compattazione lascia un SEGNO, e il segno non si moltiplica

Ogni compattazione SHALL lasciare un segno persistente, legato alla sessione,
letto dal fotogramma che la dichiara. Senza, una compattazione è invisibile: la
conversazione si accorcia e nessuno sa perché.

Il riconoscimento SHALL essere DIFENSIVO: i nomi dei campi sono cambiati fra le
versioni dello strumento, quindi SHALL essere provati più nomi alternativi e
SHALL degradare con grazia. Un motivo sconosciuto SHALL essere DICHIARATO tale,
non inventato. Un conteggio negativo o non numerico SHALL essere SCARTATO, non
convertito.

Un fotogramma che NON è un confine di compattazione SHALL restituire «niente»,
e la guardia SHALL riconoscere solo la coppia esatta di tipo e sottotipo.

Segni ripetuti sullo STESSO punto di ancoraggio SHALL essere COLLASSATI in uno,
e questo SHALL valere anche per ancore ripetutamente ASSENTI: senza, ogni
riaggancio ne aggiunge uno e la cronologia si riempie di confini che
descrivono lo stesso evento. Un'ancora che AVANZA SHALL invece produrre un segno
nuovo.

I segni SHALL essere per sessione e in ordine di creazione.

Il conteggio DOPO SHALL essere colmato a posteriori sul segno più recente che ne
è privo, e SHALL essere RIFIUTATO se non è MINORE di quello prima: una
compattazione non fa crescere il contesto, e accettare un numero più grande
scrive nel registro una cosa che non può essere successa. Un «dopo» SHALL essere
accettato anche quando il «prima» non è mai stato registrato.

Il colmo SHALL restituire il segno aggiornato — serve a ridiffonderlo — oppure
«niente» quando non c'era nulla da colmare.

#### Scenario: due confini sullo stesso punto
- **GIVEN** due dichiarazioni con la stessa ancora
- **THEN** SHALL restare un segno solo

#### Scenario: un «dopo» più grande del «prima»
- **GIVEN** un conteggio successivo non inferiore al precedente
- **THEN** SHALL essere rifiutato

### Requirement: CCLI-01 — Un'uscita non è un errore: annullamento, spegnimento e crash sono tre cose

L'uscita del processo della riga di comando NON SHALL essere trattata come un
errore per il solo fatto di essere un'uscita: prima, QUALUNQUE uscita con un
flusso vivo produceva un errore a schermo, e premere «ferma» mostrava un
allarme.

Un'uscita PULITA con un flusso vivo SHALL essere un ANNULLAMENTO — con il
parziale consegnato — non un errore. Un'uscita non pulita DURANTE un annullamento
SHALL restare un annullamento. Un'uscita non pulita SENZA annullamento in corso
SHALL essere un ERRORE VERO: nascondere un guasto reale è l'altra metà dello
stesso difetto.

Il turno in attesa SHALL essere rigettato con il motivo GIUSTO: annullato quando
la chiusura è pulita, morte del processo con il proprio codice quando non lo è.

Senza flusso vivo — turno già concluso — NON SHALL essere chiamato NIENTE: due
notifiche per lo stesso fatto sono peggio di una.

La bandiera «sto annullando» SHALL essere alzata PRIMA che l'evento di uscita
possa arrivare, o la corsa la perde. Un annullamento deciso da un guardiano SHALL
portare la propria ragione, così quell'uscita NON SHALL MAI essere registrata
come un gesto dell'utente.

Una FERMATA SENZA intermediario SHALL comunque annullare il turno vivo con la
causa dello spegnimento: fermare il processo non avvisa nessuno, e la chat resta
a metà frase.

Una sessione dichiarata INESISTENTE dall'altro capo SHALL essere DIMENTICATA e
SHALL produrre UN solo rinvio, seguito da una nota: senza, l'identificativo morto
non viene mai scordato e ogni turno lo ricicla in un giro infinito. Una sessione
APPENA CREATA NON SHALL MAI entrare in quel recupero, e un errore diverso NON
SHALL innescarlo.

#### Scenario: premere «ferma»
- **GIVEN** un flusso vivo e un'uscita pulita
- **THEN** SHALL essere un annullamento, non un errore

#### Scenario: un crash vero
- **GIVEN** un'uscita non pulita senza annullamento in corso
- **THEN** SHALL essere un errore

#### Scenario: lo spegnimento aspetta l'uscita vera, non un tempo fisso
- **GIVEN** il server che si spegne per un riavvio
- **WHEN** i provider fermano i figli che possiedono
- **THEN** lo spegnimento SHALL attendere l'uscita reale di quei figli, con un tetto, e NON SHALL dormire un tempo fisso quando non c'è niente da attendere

### Requirement: CCLI-02 — Gli orologi non uccidono chi è fermo su una domanda a schermo

Nessun orologio SHALL uccidere un processo mentre una DOMANDA all'utente è a
schermo: il tetto di vita del figlio, essendo il più basso, costringeva la
domanda stessa a scadere prima di lui.

Il tetto di vita SHALL RIARMARSI invece di uccidere quando c'è una domanda
aperta, e SHALL scattare normalmente quando non ce n'è.

Il mietitore dell'inattività NON SHALL mietere un processo fermo su una domanda,
e SHALL essere ANNULLATO quando comincia il turno successivo e RIARMATO quando
finisce: un orologio non annullato uccide a metà lavoro un turno che parte dopo
una pausa lunga. Un processo MORTO NON SHALL essere riarmato.

Un orologio ORFANO — rimasto da una voce sostituita — NON SHALL toccare il
processo che ha preso il suo posto: la fermata avviene PER CHIAVE, e l'orfano
ammazza il figlio di qualcun altro.

Azzerare la sessione SHALL CHIUDERE la domanda aperta: una voce rimasta fa
credere che ci sia una domanda a schermo, e questo DISARMA i guardiani del turno
successivo.

Il tempo concesso alla riga di comando per un comando esterno SHALL essere
MAGGIORE di quanto possa consumare una domanda a schermo: il suo valore
predefinito è più corto, e una domanda lasciata lì muore per un orologio che non
sa niente di lei.

L'ambiente passato al processo dell'agente NON SHALL portare SEGRETI, e NON SHALL
recintare i processori: la quota è per discorso, non per tutti.

#### Scenario: una domanda a schermo e il tetto di vita
- **GIVEN** una domanda aperta al raggiungimento del tetto
- **THEN** il tetto SHALL riarmarsi invece di uccidere

#### Scenario: un turno che parte dopo una pausa lunga
- **GIVEN** un mietitore armato dal turno precedente
- **THEN** SHALL essere annullato all'inizio del turno nuovo

### Requirement: CCLI-03 — La coda per sessione serializza, e un turno che solleva non la blocca

Turni concorrenti sulla STESSA sessione SHALL essere SERIALIZZATI: sovrapporli
significa intrecciare due scritture nello stesso processo.

Un turno che SOLLEVA SHALL comunque passare la mano al successivo: senza,
la sessione si blocca per sempre.

Sessioni DIVERSE NON SHALL bloccarsi a vicenda.

#### Scenario: un turno che fallisce
- **GIVEN** un turno che solleva un'eccezione
- **THEN** il turno in coda SHALL partire lo stesso

#### Scenario: due turni sulla stessa sessione
- **GIVEN** due invii sovrapposti
- **THEN** SHALL essere eseguiti uno dopo l'altro

### Requirement: CCLI-04 — Un turno sopravvive al riavvio: si RIADOTTA, non si riesegue

Un turno in corso mentre il server riparte SHALL essere RIADOTTATO e portato a
termine IN PLACE: il parziale SHALL essere ritrasmesso, il lavoro NON SHALL
essere rieseguito. Un turno CONCLUSO mentre il server era giù SHALL chiudersi
dalla ritrasmissione, senza ripartire.

Lo stato del turno all'avvio SHALL essere letto da CHI TIENE IL PROCESSO, non
dall'ombra a database: un turno fermo su una domanda è APERTO, e all'avvio non va
ucciso.

Un turno inviato DOPO un riavvio, verso il figlio che l'intermediario ha tenuto
vivo, SHALL comunque completarsi: riconoscere il processo senza AGGANCIARE chi
chiama significa che la risposta arriva a connessioni che non esistono più, e la
chat resta appesa per sempre. Un agganciamento PERSO a metà volo SHALL poter
essere RECUPERATO. Un intermediario che MUORE a metà volo SHALL far FINIRE il
turno, non lasciarlo credere vivo.

La ritrasmissione integrale di uno store all'avvio SHALL avvenire UNA volta sola:
in produzione ventisette store fino a 6,9 MB sono ~166 MB spediti e ripiegati al
posto di 83. La sonda che ispeziona SHALL poter PARCHEGGIARE l'aggancio per chi
riadotterà, e SHALL parcheggiare SOLO quando la riadozione è promessa. Due sonde
consecutive NON SHALL pestarsi.

Il CLIENT SHALL seguire il turno attraverso il riavvio senza ricaricare la
pagina: la chat aperta riceve anche il testo prodotto mentre il server era giù,
ogni pezzo una volta sola, e le pane restano le stesse.

La ripresa mirata SHALL ripartire subito DOPO l'ultimo esito, o una domanda
aperta non torna a schermo.

Un intermediario MUTO durante una riadozione NON SHALL rigettare: SHALL uscire
dall'errore, e il figlio NON SHALL essere bollato morto. Quel rigetto risaliva
fino a scrivere un avviso di fallimento SOPRA il contenuto della riga — e proprio
lì il danno è totale, perché la riadozione l'ha già svuotata per riusarla.

#### Scenario: il server riparte a metà turno
- **GIVEN** un turno in volo e un riavvio
- **THEN** SHALL essere riadottato e completato, non rieseguito

#### Scenario: l'intermediario muore a metà volo
- **GIVEN** la morte del processo intermedio
- **THEN** il turno SHALL finire, non restare appeso

#### Scenario: la richiesta del turno si perde col collegamento
- **GIVEN** un turno nativo la cui richiesta è andata persa mentre il collegamento con l'intermediario cadeva: il processo è vivo e il giornale è vuoto
- **THEN** la richiesta SHALL ripartire da sola appena il collegamento torna, finché vive il server che l'ha mandata
- **AND** dopo un riavvio di quel server il turno SHALL chiudersi con un avviso che dice di rimandare il messaggio, che resta scritto nella chat
- **AND** la stessa richiesta arrivata due volte SHALL far lavorare il turno una volta sola, anche se la seconda arriva a turno finito
- **AND** se il processo continua a non dire di averla ricevuta, dopo due nuovi invii il turno SHALL chiudersi con un avviso che dice di rimandare il messaggio
- **AND** un turno che ha detto di essere partito NON SHALL mai essere chiuso per il suo silenzio

#### Scenario: un avviso aspetta una chat occupata
- **GIVEN** un avviso automatico rifiutato perché la chat ha un turno in volo
- **THEN** SHALL riprovare non prima di 30 secondi, e NON SHALL andare perso

#### Scenario: la scansione supera il tetto mentre la ritrasmissione arriva ancora
- **GIVEN** un riavvio sotto carico, e l'attesa della scansione dello store che scade al tetto assoluto mentre i suoi byte scorrono
- **THEN** la riadozione SHALL aspettare la conferma in ritardo e proseguire: il turno aperto SHALL arrivare intero nella sua riga
- **AND** le risposte già concluse NON SHALL ricomparire come un turno risvegliato
- **AND** finché la scansione aspetta, il guardiano della rotta NON SHALL dichiarare morto il turno né fermarne il figlio: SHALL aspettare l'esito della riadozione

#### Scenario: la chat aperta attraverso un riavvio
- **GIVEN** una chat aperta con un turno lento in streaming
- **WHEN** il server resta giù 2,5 s e poi riparte
- **THEN** la pagina non si ricarica, le pane restano le stesse e ogni pezzo del turno compare una volta sola, fino all'ultimo

### Requirement: CCLI-05 — Un esito SENZA testo chiude comunque il turno

Un esito finale privo di testo SHALL CHIUDERE il turno. Scartarlo perché vuoto è
ciò che rendeva una compattazione un turno che non finisce MAI: la coda seriale
resta presa, il messaggio successivo si accoda dietro, e mezz'ora dopo un
guardiano uccide il figlio scrivendo in chat che il modello non dava segni di
vita — sopra una compattazione perfettamente riuscita.

L'unica riga che SHALL restare rumore è quella di attesa: NON SHALL chiudere
niente.

Un esito con testo SHALL continuare a chiudere il turno col proprio testo, e un
esito d'ERRORE senza testo SHALL chiuderlo ugualmente: cadeva nello stesso buco.

Dopo la chiusura, il messaggio in coda SHALL partire davvero.

#### Scenario: una compattazione riuscita
- **GIVEN** un esito finale senza testo
- **THEN** il turno SHALL chiudersi e il messaggio in coda SHALL partire

#### Scenario: la riga di attesa
- **GIVEN** l'esito che dichiara di essere in attesa
- **THEN** NON SHALL chiudere niente

### Requirement: CCLI-06 — Persa la sessione, la conversazione si ricostruisce dal database

Quando la sessione sul disco non esiste più, il messaggio successivo SHALL essere
preceduto da un RIEPILOGO ricostruito dalle righe salvate, così il modello vede
il filo del discorso.

Lo stesso SHALL valere per una sessione che su disco c'è ma non ha la storia:
interrotta dopo aver preso il primo messaggio e prima di registrarlo, ha un
transcript senza risposte del modello e senza riepilogo. Il riepilogo SHALL
restare dovuto finché il messaggio che lo porta non è scritto alla sessione, e
un messaggio rifiutato perché la sessione da riprendere non esiste SHALL essere
rimandato da sé su una sessione nuova.

Il riepilogo SHALL essere costruito solo quando c'è davvero qualcosa da
ricostruire: nessun messaggio, o il solo turno appena scritto, NON SHALL
produrlo.

SHALL essere percorso il RAMO ATTIVO in ordine, escludendo il turno appena
aggiunto, e i turni A METÀ SHALL essere saltati.

I marcatori interni SHALL essere RIMOSSI e le buste di contesto di altri
fornitori SHALL essere SALTATE: sono nostre, non fanno parte della conversazione.

Oltre un tetto di turni SHALL essere TRONCATO, e l'omissione SHALL essere
DICHIARATA. Sotto il tetto NON SHALL essere troncato niente.

#### Scenario: chiusura forzata prima che il messaggio sia registrato
- **GIVEN** un turno bloccato su una sessione nuova, chiuso a forza
- **WHEN** arriva il messaggio successivo
- **THEN** la richiesta al modello SHALL contenere i messaggi precedenti

#### Scenario: rami fratelli
- **GIVEN** una conversazione con rami alternativi
- **THEN** SHALL essere percorso il ramo attivo

#### Scenario: oltre il tetto dei turni
- **GIVEN** più turni del tetto
- **THEN** SHALL essere troncato, dichiarando l'omissione

### Requirement: CCLI-07 — L'argomentario è un contratto FOTOGRAFATO, e le leve del prefisso sono MISURATE

Gli argomenti passati alla riga di comando SHALL essere fissati da un banco che
li fotografa: se qualcuno tocca una bandiera, il rosso SHALL arrivare LÌ e non in
produzione al primo turno — che è com'è andata finora, visto che nessun banco
nominava le bandiere critiche.

Ogni bandiera SHALL avere il proprio valore SUBITO DOPO: niente coppie spaiate.
Il canale dei permessi SHALL esserci in OGNI modalità, inclusa quella che
permette tutto.

Le leve che riducono il prefisso SHALL viaggiare nello STESSO blocco di
impostazioni e SHALL essere INDIPENDENTI: ognuna SHALL poter essere accesa da
sola, e ognuna SHALL poter essere vista FALLIRE quando è spenta. Una bandiera
condizionata da un'altra è come si desincronizza da sé stessa — ed è già costato
tutti i comandi esterni per un giorno.

Le impostazioni SHALL viaggiare come ARGOMENTO, non come ambiente: leggerle
dalle sorgenti dell'utente farebbe vincere il file di chi usa l'applicazione su
ciò che il prodotto ha deciso. Un valore nullo NON SHALL emettere la bandiera.

Il taglio degli strumenti SHALL essere un elenco di soli NOMI in UN argomento, e
SHALL essere DIVERSO fra lavoro dispacciato e chat. Gli strumenti che rendono
CAPACE l'agente NON SHALL essere in nessuna delle due liste, e la lista della
chat SHALL essere un SOTTOINSIEME di quella dispacciata. Il taglio SHALL poter
essere spento del tutto.

Il tetto ai risultati dei comandi esterni SHALL viaggiare come TESTO, perché è lì
che la riga di comando lo legge, e in sua assenza NON SHALL essere imposto
niente.

Il troncamento delle descrizioni SHALL usare un valore che la riga di comando non
IGNORA: lo zero viene ignorato e l'elenco resta intero.

Le abilità NON SHALL sparire: la bandiera che le spegne NON SHALL comparire.

Nella modalità a un colpo solo NON SHALL comparire la bandiera prolissa: con
l'uscita strutturata renderebbe l'uscita un elenco di eventi. Una scrittura di
configurazione FALLITA SHALL ripiegare senza restrizione, e NON SHALL inventare
un percorso.

#### Scenario: una bandiera modificata
- **GIVEN** un cambiamento negli argomenti
- **THEN** il banco della fotografia SHALL fallire

#### Scenario: una leva spenta
- **GIVEN** una leva del prefisso disattivata
- **THEN** il banco SHALL poterla vedere fallire

### Requirement: CCLI-08 — La riga di comando installata si DIAGNOSTICA, non si sbarra

La versione della riga di comando SHALL essere CONSULTATA da una decisione, non
solo mostrata: finiva unicamente dentro una diagnostica come testo, e una
versione troppo vecchia si scopriva a turno morto, con un errore di argomento
sconosciuto che nessuno collegava all'aggiornamento della settimana prima.

Il verdetto SHALL essere una DIAGNOSI, NON un cancello: un falso negativo che
spegne il fornitore è peggio del sintomo che evita.

Sotto il minimo SHALL essere DETTO, senza essere un divieto. Le bandiere critiche
mancanti SHALL essere ELENCATE, con dentro COSA si rompe: una bandiera assente
che porta via ogni comando esterno e ogni scrittura fuori dalla cartella, in
silenzio, non è una nota di versione.

Una versione ILLEGGIBILE SHALL essere ASSENZA DI INFORMAZIONE, non un guasto. Una
versione FUTURA SHALL restare compatibile finché non si dichiara una rimozione.
Una versione senza l'ultima cifra SHALL valere zero.

Il meccanismo delle rimozioni SHALL essere provato anche quando l'elenco è
VUOTO: un cancello che nessuno ha ancora armato deve essere già verificabile.

#### Scenario: una bandiera critica assente
- **GIVEN** una riga di comando di generazione precedente
- **THEN** SHALL essere elencata la bandiera e cosa si rompe

#### Scenario: una versione illeggibile
- **GIVEN** una stringa di versione non interpretabile
- **THEN** SHALL valere «non lo so», senza motivo di allarme

### Requirement: CCLI-09 — Il testo iniettato dalla riga di comando si stacca dal prefisso tecnico

Il testo che la riga di comando inietta dopo l'esecuzione di un'abilità SHALL
essere SEPARATO dal proprio prefisso tecnico prima di essere mostrato:
inoltrarlo come risposta lo incollava DENTRO la risposta a schermo, senza
nemmeno uno spazio in mezzo.

Il corpo su più righe SHALL restare INTERO. Un prefisso SENZA corpo, e un testo
vuoto, NON SHALL produrre niente da mostrare. La forma senza prefisso SHALL
passare intera.

#### Scenario: un'abilità con prefisso tecnico
- **GIVEN** un testo iniettato con l'intestazione tecnica
- **THEN** SHALL essere mostrato il solo corpo

#### Scenario: solo il prefisso
- **GIVEN** un prefisso senza corpo
- **THEN** NON SHALL essere mostrato niente

### Requirement: CCLI-10 — Il completamento a un colpo solo non restituisce MAI il testo grezzo

Nel completamento senza streaming SHALL essere estratto il CONTENUTO e il
CONSUMO dall'evento di esito. In un ELENCO di eventi SHALL vincere l'evento di
esito, MAI il testo grezzo: l'evento di apertura porta l'identificativo del
modello, e restituire il grezzo faceva leggere quel nome come se fosse la
risposta.

I gettoni della richiesta SHALL comprendere anche quelli riletti dalla memoria.

Senza evento di esito il contenuto SHALL essere VUOTO — chi chiama ha un
ripiego — non il testo grezzo. Un'uscita che non è strutturata SHALL passare come
testo semplice.

#### Scenario: un elenco di eventi
- **GIVEN** più eventi con dentro l'apertura e l'esito
- **THEN** SHALL vincere l'esito, e il grezzo NON SHALL comparire

#### Scenario: nessun evento di esito
- **GIVEN** un'uscita strutturata senza esito
- **THEN** il contenuto SHALL essere vuoto

### Requirement: CCLI-11 — I comandi esterni che si riscaricano a ogni avvio restano FUORI dalla sessione

Un comando esterno configurato globalmente che si RISCARICA a ogni avvio SHALL
essere ESCLUSO dall'inclusione automatica in sessione.

La regola SHALL essere STRETTISSIMA, perché il rischio da tenere basso è il
FALSO POSITIVO: escludere un comando che serviva è peggio che tenerne uno lento,
perché chi usa l'applicazione perde una capacità senza capire perché. SHALL
concorrere il tipo a processo, un avviatore che scarica, E la conferma
automatica.

Un comando che non ha un processo da far ripartire NON SHALL contare, anche se
porta un comando scritto. Un binario locale NON SHALL contare. Un avviatore
SENZA conferma automatica NON SHALL contare: non partirebbe nemmeno.

Un ingresso malformato NON SHALL far esplodere la restrizione.

Per il lavoro dispacciato SHALL essere scritta una configurazione che espone SOLO
il nostro ponte, col profilo ridotto, in modo RESTRITTIVO: quel ramo NON SHALL
leggere la configurazione personale, o smette di essere deterministico. Il profilo
ridotto SHALL essere un SOTTOINSIEME stretto di quello pieno.

#### Scenario: un avviatore che scarica, con conferma automatica
- **GIVEN** un comando esterno di quella forma
- **THEN** SHALL essere escluso dall'inclusione automatica

#### Scenario: un binario locale
- **GIVEN** un comando esterno che parte da un binario installato
- **THEN** NON SHALL essere escluso

### Requirement: CCLI-12 — Una CLI che esce presto NON deve portarsi dietro il server

Scrivere il prompt sullo stdin di un processo gia' uscito produce EPIPE, e
quell'errore arriva ASINCRONO mentre lo stream si chiude: nasce dentro `end()`,
non dentro `write()`, quindi nessun try/catch attorno alla scrittura puo'
vederlo. Senza un ascoltatore sullo stream diventa un'eccezione non gestita, e
il runtime abbatte l'INTERO processo del server invece della sola chat.

Il sistema SHALL ascoltare l'errore sullo stdin di ogni CLI che avvia — sia nel
turno singolo sia nella sessione lunga, dove la CLI puo' morire fra un turno e
l'altro — e SHALL lasciare che sia la chiusura del processo a riportare
l'uscita non-zero.

Una CLI che esce presto e' ORDINARIA, non una stranezza da banco di prova:
binario sbagliato, crash all'avvio, versione incompatibile. Su
un'installazione utente lo stesso EPIPE spegnerebbe il server mentre l'utente
sta lavorando.

Misurato il 2026-08-27 (run 33030011608): il server di test e' morto a meta'
corsa e si e' portato dietro ~200 prove mai partite, tutte a 0ms.

#### Scenario: la CLI e' gia' uscita quando le si scrive il prompt
- **GIVEN** un processo CLI che termina prima di leggere il proprio stdin
- **WHEN** il server gli scrive addosso un prompt piu' grande della pipe
- **THEN** il server SHALL restare vivo
- **AND** l'uscita non-zero SHALL essere riportata dalla chiusura del processo

### Requirement: CODEX-01 — Il consumo è quello dell'ULTIMA chiamata, e un errore incapsulato si apre

Gli eventi del fornitore a riga di comando alternativo SHALL essere instradati
verso il gestore del flusso senza avviare la riga di comando reale nei banchi:
richiederebbe una sessione autenticata e un servizio deterministico, e la
complessità vera sta comunque nei traduttori.

Il consumo del CONTESTO SHALL essere letto dall'ULTIMA chiamata, MAI dal totale
del turno: il totale somma tutte le chiamate, ed è esattamente l'errore che
faceva dichiarare al divisore della compattazione un contesto ESPLOSO. L'uscita
NON SHALL entrare nel contesto.

I nomi dei campi del consumo sono CAMBIATI fra le versioni: SHALL essere accettate
le varianti, comprese quelle di stile diverso e quelle annidate. Conteggi
NEGATIVI o non finiti SHALL essere SCARTATI.

Un consumo a ZERO NON SHALL accendere un indicatore vuoto, e un evento di
conteggio senza il proprio blocco NON SHALL emettere niente. Il totale di FINE
TURNO NON SHALL accendere l'indicatore: è un aggregato.

Senza una finestra dichiarata SHALL essere passato «non lo so».

Un messaggio d'errore incapsulato SHALL essere APERTO, fino a un tetto di
livelli, e SHALL FERMARSI quando incontra qualcosa che non è più incapsulato o
che non porta un messaggio. In assenza di tutto SHALL restare un testo
predefinito, non un vuoto.

L'uscita di un comando in corso SHALL essere ACCUMULATA per comando, e l'ultimo
parziale SHALL fare da ripiego quando l'esito non porta l'uscita. Un tipo di
evento SCONOSCIUTO SHALL essere IGNORATO.

#### Scenario: il totale del turno
- **GIVEN** un evento che porta sia l'ultima chiamata sia il totale
- **THEN** SHALL essere letta l'ultima chiamata

#### Scenario: un errore incapsulato due volte
- **GIVEN** un messaggio d'errore codificato dentro un altro
- **THEN** SHALL essere aperto fino al messaggio leggibile

### Requirement: CODEX-02 — Il turno riprende con `codex exec resume`, non con la cronologia ricostruita a mano

Il thread id del fornitore SHALL essere catturato dal primo evento `thread.started`
e persistito subito, prima ancora che il turno finisca: un crash o un abort a
metà turno NON SHALL perdere l'id già ricevuto.

Un turno successivo con un thread id persistito SHALL riprendere via
`codex exec resume <thread_id>` quando il rollout di quel thread esiste ancora
su disco. In quel caso SHALL essere inviato SOLO il nuovo messaggio: la
cronologia NON SHALL essere ricostruita lato client, perché il fornitore la
tiene già server-side.

Il primo turno di un RAMO (CHAT-FORK-01, riga in `chat_forks` con runtime
`codex-cli` e `parent_ref` valorizzato), che non ha ancora un thread suo, SHALL
partire con `codex exec fork <thread madre>` e il prompt da stdin, con `-` come
argomento del prompt: misurato su codex-cli 0.153.4, senza `-` `codex exec fork`
non legge stdin, crea il thread ed esce 0 senza fare il turno. Anche qui SHALL
essere inviato SOLO il nuovo messaggio; il thread nuovo arriva da
`thread.started` e si salva come ogni altro. Il fork SHALL valere solo se il
rollout della madre esiste e ha ancora la dimensione registrata al momento del
ramo (`parent_at`): una madre che ha fatto turni dopo li porterebbe nel ramo.
Altrimenti, o se il fork fallisce, `parent_ref` SHALL essere azzerato e il
turno SHALL partire fresco. Il fork SHALL avvenire al più una volta: all'arrivo
del `thread.started` di un turno `fork`, insieme al salvataggio del thread,
`parent_ref` e `parent_at` SHALL diventare nulli. Un thread del ramo dimenticato
dopo (rollout sparito, resume morto) SHALL ripartire fresco con la cronologia
del database, MAI con un altro fork dalla madre. `parent_ref` SHALL essere nullo
anche quando CHAT-FORK-01 lo lascia tale (Modifica o Rigenera sul ramo attivo,
righe dopo il punto oltre agli avvisi di background).

Un thread id persistito il cui rollout NON esiste più (o assente) SHALL essere
scartato, e il turno SHALL ripartire fresco con `codex exec`, tornando alla
cronologia ricostruita in markdown come SOLO in quel caso di fallback (per un
ramo, quella cronologia è la storia copiata).

#### Scenario: prima riga di un turno fresco
- **GIVEN** un turno che parte con `codex exec --json` (nessun thread id salvato)
- **WHEN** arriva l'evento `thread.started`
- **THEN** il thread id SHALL essere salvato subito, prima di ogni evento successivo

#### Scenario: turno successivo con rollout ancora presente
- **GIVEN** un thread id persistito il cui rollout esiste ancora
- **THEN** il turno SHALL usare `codex exec resume <thread_id>`
- **AND** il prompt inviato SHALL contenere SOLO il nuovo messaggio

#### Scenario: thread id persistito ma rollout sparito
- **GIVEN** un thread id persistito il cui rollout NON esiste più
- **THEN** il turno SHALL ripartire fresco con `codex exec`
- **AND** il thread id stantio SHALL essere dimenticato

#### Scenario: primo turno di un ramo Codex
- **GIVEN** un ramo senza thread suo, con `parent_ref` = T e il rollout di T della stessa dimensione di `parent_at`
- **WHEN** si monta l'argv del turno
- **THEN** l'argv è `exec fork T --json --skip-git-repo-check`, i flag condivisi con la sandbox via `-c`, e `-` in fondo
- **AND** il prompt contiene SOLO il nuovo messaggio

#### Scenario: la madre è andata avanti
- **GIVEN** lo stesso ramo, con il rollout di T più lungo di `parent_at`
- **WHEN** parte il primo turno
- **THEN** il turno parte fresco con `codex exec` e la cronologia in markdown della storia copiata
- **AND** `parent_ref` del ramo diventa nullo

#### Scenario: il fork di un ramo Codex si consuma
- **GIVEN** un ramo Codex il cui primo turno `fork` ha ricevuto `thread.started` con il thread R, poi 2 turni suoi, poi il rollout di R cancellato, e la madre ferma
- **WHEN** parte il turno dopo
- **THEN** `parent_ref` del ramo è nullo dal primo `thread.started`
- **AND** il turno parte fresco con `codex exec` e la cronologia in markdown della storia copiata e dei 2 turni del ramo, non con `exec fork`

### Requirement: DELTA-01 — Il cumulativo si converte in pezzi per UN fornitore solo

Un fornitore che manda il testo INTERO a ogni evento SHALL essere convertito in
pezzi nuovi, e la conversione SHALL avvenire in UN posto dichiarato — non
indovinata a valle.

La conversione NON SHALL essere applicata a chi manda già i pezzi: su quelli è
una PERDITA DI DATI MUTA. Due pezzi UGUALI di fila — una parola ripetuta, due
ritorni a capo, due segni uguali in una tabella — diventerebbero uno solo, e la
riga salvata e lo schermo direbbero la stessa cosa sbagliata.

Il testo ricomposto dai pezzi SHALL essere IDENTICO all'ultimo cumulato. Un
cumulato IDENTICO al precedente NON SHALL produrre niente. Il primo evento SHALL
produrre tutto. Un cumulato che NON estende il precedente SHALL ripartire INTERO,
non mutilato.

Una conversazione con due turni consecutivi dello stesso ruolo SHALL essere
RICUCITA prima di essere consegnata: l'interfaccia del modello la rifiuta con un
errore secco e l'intero turno va perso. I turni VUOTI SHALL sparire — nel
database vivo se ne contavano centosettanta — l'assistente in TESTA SHALL essere
tolto, e il messaggio nuovo in coda SHALL fondersi col turno che lo precede.

#### Scenario: due pezzi uguali di fila
- **GIVEN** un fornitore che manda già i pezzi
- **THEN** la conversione NON SHALL essere applicata, e nessun pezzo SHALL sparire

#### Scenario: due turni dello stesso ruolo
- **GIVEN** una conversazione non alternata
- **THEN** SHALL essere ricucita prima della consegna

### Requirement: FAST-MODE-06 — Lo stato della modalità rapida si LEGGE, e «non lo so» non è «spenta»

Lo stato della modalità rapida SHALL essere letto dagli eventi che lo portano —
sia all'apertura sia alla chiusura del turno — e il formato SHALL essere quello
REALE della riga di comando, non uno inventato.

Un evento che NON ne parla SHALL dare «non lo so», che NON SHALL essere
confuso con «spenta»: finché non lo sappiamo il comando NON SHALL essere mandato
al buio, ma il pulsante NON SHALL essere spento.

Un motivo ASSENTE SHALL valere «niente la blocca». Valori FUORI dall'insieme
noto NON SHALL essere inoltrati: chi guarda non deve indovinarli.

Il comando SHALL essere mandato SOLO quando serve, e sempre ESPLICITO: se lo
stato è già quello voluto NON SHALL essere mandato niente. Se la modalità è
BLOCCATA NON SHALL esserle parlato: il rifiuto finirebbe nella chat.

Un ri-annuncio IDENTICO NON SHALL essere trattato come un cambiamento.

Il moltiplicatore di costo SHALL essere CALCOLATO dal listino, non scritto a
mano: cambia il listino, cambia il numero. Fuori dalla famiglia che la offre NON
SHALL esserci nessun numero, e un modello SENZA prezzo SHALL dare «nessun
numero», non uno zero.

#### Scenario: nessuno ha ancora parlato
- **GIVEN** nessun evento che dichiari lo stato
- **THEN** NON SHALL essere mandato nessun comando, e il pulsante SHALL restare vivo

#### Scenario: un modello senza prezzo
- **GIVEN** un modello di cui non si conosce il listino
- **THEN** NON SHALL essere mostrato nessun moltiplicatore

#### Scenario: il moltiplicatore viene dal listino fast del modello
- **GIVEN** Opus 5.5, con prezzo standard $4/$20 e fast mode $8/$40 (Opus 5 e 4.8: $5/$25 e $10/$50)
- **THEN** il moltiplicatore SHALL essere 2, non 2,5
- **AND** un modello senza riga fast (Opus 4.7, Sonnet) NON SHALL avere nessun numero

### Requirement: FAST-MODE-04 — Un comando che non si può usare NON occupa una riga

Quando la riga di comando dichiara che la modalità rapida NON è disponibile — ad
esempio perché la via usata dalle chat richiede un'adesione separata — il
pulsante NON SHALL comparire affatto.

NON SHALL essere mostrato disattivato, e NON SHALL fare in silenzio una cosa
DIVERSA: prima, con lo stesso clic, il server sostituiva il modello con uno più
piccolo — il comando prometteva una cosa e ne faceva un'altra.

Gli ALTRI comandi della riga SHALL restare al loro posto: togliere quello
indisponibile NON SHALL spostare né nascondere il resto.

#### Scenario: la modalità è dichiarata non disponibile
- **GIVEN** un motivo di indisponibilità dichiarato dalla riga di comando
- **THEN** il pulsante NON SHALL essere presente

#### Scenario: gli altri comandi
- **GIVEN** il pulsante assente
- **THEN** gli altri comandi della riga SHALL restare visibili

### Requirement: FAST-MODE-05 — Sotto il comando c'è QUANTO COSTA, e il numero non è un bersaglio

Quando la modalità rapida è disponibile, accanto al comando SHALL essere mostrato
il MOLTIPLICATORE di costo: «più veloce» da solo non è un'informazione finché non
si dice quanto costa.

Il numero SHALL comparire ANCHE nella descrizione al passaggio: il solo
distintivo non dice DI COSA è il multiplo.

Il distintivo NON SHALL essere un bersaglio tattile a sé — gli eventi del
puntatore SHALL essere spenti su di esso — e NON SHALL far crescere l'altezza del
comando.

#### Scenario: la modalità è disponibile
- **GIVEN** un moltiplicatore dichiarato
- **THEN** SHALL essere mostrato accanto al comando e nella descrizione

#### Scenario: il distintivo
- **GIVEN** il distintivo del costo
- **THEN** NON SHALL ricevere eventi del puntatore né cambiare l'altezza del comando

### Requirement: CHAT-QUEUE-03 — «Ferma» ferma, e tre messaggi in coda partono in UN turno

La coda dei messaggi SHALL essere disegnata UNA volta sola: due rappresentazioni
della stessa coda a due centimetri di distanza sono due verità da tenere
allineate.

Premere FERMA NON SHALL far partire il messaggio successivo. Lo svuotamento della
coda NON SHALL avere come unica condizione «non sta più scrivendo»: si preme
fermare per fermare l'agente, e partiva il messaggio dopo senza che nessuno
l'avesse chiesto. Dal 03/09/2026 il comando che manda subito resta offerto
anche a coda ferma, e la regola su quando esiste e cosa promette è
CHAT-QUEUE-04.

Un messaggio in coda SHALL essere MODIFICABILE e RIMUOVIBILE prima di partire.
SHALL esistere un comando per mandarlo SUBITO senza aspettare la fine del turno.

Alla ripresa la coda SHALL ripartire dalla TESTA: nessun sorpasso. Più messaggi
accodati SHALL partire INSIEME, in UN SOLO turno, e comparire come UNA bolla:
estrarne uno per volta significa tre giri di modello e tre volte il contesto per
una cosa sola.

Un COMANDO NON SHALL essere accodato: agisce subito.

Un rifiuto per «turno già in volo» SHALL mettere il messaggio in TESTA alla coda e
farlo partire a fine turno, e NON SHALL lasciare a schermo una bolla fantasma.
«Fine turno» è quella che dice il server (CHAT-QUEUE-07), non la fine di uno
stream o lo stato di una finestra.

#### Scenario: si preme ferma
- **GIVEN** un messaggio in coda e il turno fermato
- **THEN** il messaggio SHALL restare in coda

#### Scenario: tre messaggi accodati
- **GIVEN** tre messaggi in coda e un turno che finisce
- **THEN** SHALL partire insieme, in un turno solo

### Requirement: CHAT-QUEUE-04 — An idle queue still has its send-now control

The send-now command of the queue SHALL be rendered whenever the queue holds at
least one message and a handler for it exists, whether or not a turn is in
flight. With a turn in flight it SHALL promise to stop that turn first; with
nothing running it SHALL fire the queue right away, and its label SHALL say
which of the two it does. It SHALL NOT be rendered without a handler, and an
empty queue SHALL render nothing at all.

> **Why.** The control used to exist only while a turn was in flight, on the
> theory that its job is to cut a running turn short. But a queue can be idle
> for reasons that are not a choice: the turn it waited for ended while this
> window was not listening (a reload, a relaunch, a socket lost for a second).
> The dashed bubbles then sat in the transcript with no control that could
> fire them, and the way out was to copy the text, delete the bubble and type
> it again. Since 2026-09-03 the command is there in both states; what changes
> with the state is what it promises.

#### Scenario: a queue with a turn in flight
- **GIVEN** one queued message and a turn still streaming
- **THEN** the send-now control is rendered and marked as busy

#### Scenario: a queue nobody released
- **GIVEN** one queued message and no turn in flight
- **THEN** the send-now control is rendered and marked as idle
- **AND** pressing it fires the queue now

#### Scenario: nothing to send
- **GIVEN** an empty queue
- **THEN** the queue renders nothing, and no send-now control

### Requirement: CHAT-QUEUE-05 — Il banner dei messaggi non inviati dice QUALE chat, e ci porta

Quando uno o più messaggi non sono partiti, il banner SHALL mostrare una riga
per chat, con il nome del topic, il conteggio e un'anteprima del testo: un
conteggio globale senza nome manda la persona a cercare la chat a mano.

Il click su una riga SHALL aprire o mettere a fuoco quella chat; «Riprova» e
«Scarta» SHALL agire per riga, non su tutte le chat insieme. Le stringhe SHALL
passare dai cataloghi i18n. Su un telefono il banner SHALL stare sopra la barra
in basso, non sopra il composer.

#### Scenario: due chat con messaggi fermi
- **GIVEN** un messaggio non inviato in due chat diverse
- **THEN** il banner SHALL mostrare due righe con i due nomi, e il click sulla prima SHALL portare a quella chat

#### Scenario: scarta una riga
- **GIVEN** due righe nel banner
- **WHEN** la persona scarta la prima
- **THEN** la seconda SHALL restare

### Requirement: CHAT-QUEUE-06 — Il messaggio non inviato sta nella SUA chat, e niente lo copre o lo taglia

Un messaggio non inviato di una chat che è A SCHERMO SHALL comparire dentro
quella chat, come striscia sopra il suo composer, con il testo, «Riprova» e
«Scarta». La striscia sta nel flusso: NON SHALL coprire il composer.

I messaggi delle chat NON a schermo SHALL comparire in una fascia che non copre
nessuna pane: sul desktop sotto la griglia, nel flusso; sul telefono nella fascia
degli avvisi sopra la barra in basso, visibile anche col cassetto aperto. Nessuna
delle due SHALL essere tagliata da un contenitore o dal bordo della finestra.
Toccare una riga della fascia SHALL portare alla chat (sul telefono chiudendo il
cassetto), e da lì il messaggio passa nella striscia della chat.

Motivo: il 24/09 il vecchio avviso galleggiava sopra la griglia, e con tre
colonne cadeva sul composer della pane al centro, qualunque fosse la chat del
messaggio, ed era tagliato.

#### Scenario: tre colonne, un messaggio nella colonna di destra
- **GIVEN** tre chat aperte in tre colonne e un messaggio non inviato della chat di destra
- **THEN** la striscia SHALL stare dentro la chat di destra, intera, senza sovrapporsi a nessun composer

#### Scenario: un messaggio di una chat chiusa
- **GIVEN** un messaggio non inviato di una chat senza tab
- **THEN** la fascia SHALL mostrarlo intero, senza sovrapporsi a nessuna chat

### Requirement: CHAT-QUEUE-07 — A queued message leaves only after the REAL end of the turn, as the server decides it

A message written while a turn runs SHALL reach the provider only after that
turn has really ended: for claude-code the CLI's `result` (or its exit), for the
other runtimes the end of their turn process or request. The decision SHALL be
the server's: one ledger of open turns per session, holding a session open while
the route streams a turn, while the CLI is between a turn's `system/init` and
its `result` whoever started it (a background task's report, a cron fire, a
Monitor), and, after a restart, while the boot has not yet decided about a
session whose child may be mid-turn. Every open/close SHALL be broadcast to every
window, and a window that (re)connects SHALL receive the open turns.

The queue SHALL drain on that word and on nothing else: not on a `stream:end`,
not on the window's own streaming flag, not on a history read, not on a 409's
cleanup. A message written during a turn SHALL remember that turn, durably and
for every window, and SHALL NOT leave before the server has said that turn is
over. A Stop seen from another device SHALL hold that device's queue too. A
question or a plan approval on screen SHALL keep the queue waiting for the
person. Several queued messages SHALL still leave as ONE turn, in order, with
their attachments; a batch refused with «turn in flight» SHALL go back whole,
with the same ids, and SHALL wait for the refusing turn; the batch SHALL carry
its head's id as idempotency key, so two windows that both claimed it send it
once.

The server SHALL be safe on its own. The 409 gate SHALL read the same ledger. A
message that still reaches a provider while a turn of the same session runs
SHALL be parked and released at that turn's end, and SHALL NEVER be written into
the running turn: claude-code (direct child and broker alike) waits for the
CLI's `result` before writing to stdin, and the CLI's own turn keeps its own
row; Codex waits for the previous `codex exec` of the thread to exit; ACP waits
for the previous `session/prompt` to be answered. A Stop pressed while a message
is parked SHALL mean nothing is written, and SHALL still stop the turn the
message was parked behind.

How a turn ended SHALL travel with its close, because every window drains on
the close and the route's `stream:end` comes after it: a person's Stop
(`stopped`) and a question left for the person (`awaitsHuman`, the plan
approval) SHALL be part of the closing `turn:state`, and a window that connects
SHALL receive the sessions whose last turn ended waiting for a person, and the
latest turn a person stopped on each session since the server started
(`lastStop`), kept past the turns after it. What was queued before a Stop SHALL
hold on it in every window, whenever that window hears it; the person's own
send, «send now» or emptying the queue SHALL lift it for every window of the
profile, and a later word of the same Stop SHALL NOT hold the queue again.
A Stop of a server that has since restarted SHALL NOT hold a message queued
after it: a window that stayed open through the restart SHALL know of that
Stop only what a window opened after it knows, the holds it already raised.

A Stop on claude-code SHALL close the session's turn at once: the stopped child
takes no more input and its tail belongs to nobody, so waiting for its exit
(seconds under load, forever if the SIGINT is lost) only kept a message typed
after the Stop waiting.

> **Why.** 29/09, Attilio: «assicuriamoci che i messaggi che sono da inviare in
> coda effettivamente vengano gestiti come fa anche Claude Code, perché vedo che
> a volte li invia anche prima che finisca il turno». Measured on production
> (15-29/09): 7 messages reached the CLI in the middle of a turn, 4 of them
> because the CLI had opened a turn by itself and Topics registered it only at
> the model's first line (p50 4.7 s, p90 13.6 s later): the 409 gate was open
> and the message was written into that turn (chat 33966f4e, 27/09 21:31 and
> 21:42). Claude Code's interactive mode, by its documentation, hands queued
> messages to the model at the next tool boundary of the running turn; Topics
> keeps them for the end of the turn, which is the behaviour asked for here.

#### Scenario: the CLI opens a turn by itself
- **GIVEN** a claude-code chat whose CLI starts a turn on a background task's report
- **WHEN** the person sends a message before the model has written anything
- **THEN** the server SHALL refuse it as «turn in flight», and the window SHALL queue it for that turn
- **AND** the CLI SHALL read the message only after that turn's `result`, once

#### Scenario: a reconnect in the middle of a turn
- **GIVEN** a queued message and a turn of several assistant messages and tool calls
- **WHEN** the window's socket drops and reconnects mid-turn
- **THEN** the message SHALL NOT leave before the turn's real end, and SHALL leave once after it

#### Scenario: a message that slips past the gate
- **GIVEN** a message that reaches the provider while the CLI is in a turn of its own
- **THEN** nothing SHALL be written to stdin before that turn's `result`
- **AND** a Stop pressed meanwhile SHALL leave stdin untouched

#### Scenario: a Stop on another device
- **GIVEN** a queued message on the phone and the turn stopped from the desktop
- **THEN** the phone's queue SHALL hold, whatever the runtime and even when the child had not started its turn yet
- **AND** a later turn that ends plainly SHALL NOT release it: only the person's own send does

#### Scenario: a Stop on another device while the phone's socket is down
- **GIVEN** a queued message on the phone, whose socket is closed (the app in the background)
- **WHEN** the desktop stops the turn, and the phone reconnects after the close, or after a later turn
- **THEN** the phone's queue SHALL hold on that Stop
- **AND** the person's next message SHALL take it along, in one turn

#### Scenario: Stop, then a message typed at once
- **GIVEN** a claude-code turn stopped by the person, whose child takes seconds to exit
- **WHEN** the person types a message right after the Stop
- **THEN** it SHALL reach the CLI once, after the Stop, and SHALL NOT stay queued

#### Scenario: two windows of one profile, «send now» in one
- **GIVEN** a Stop lifted by «send now» in one window
- **WHEN** the other window reads the close of the stopped turn after that
- **THEN** it SHALL NOT hold the queue again, and a message queued in the next turn SHALL leave at its end

#### Scenario: a Stop heard before a server restart
- **GIVEN** a window that heard a Stop with nothing queued, and stayed open while the server restarted
- **WHEN** another window of the profile queues a message during a turn of the new server
- **THEN** the message SHALL leave at the end of that turn

#### Scenario: a plan approval left by a turn started elsewhere
- **GIVEN** a queued message and a turn, started from another device or the board, that ends on a plan approval
- **THEN** the message SHALL wait while the approval is unanswered, even in a window whose transcript does not show it yet
- **AND** SHALL leave with the person's answer

#### Scenario: Stop on the CLI's own turn while a message is parked behind it
- **GIVEN** a message parked behind a turn the CLI opened by itself (a cron, a report), adopted into the chat
- **WHEN** the person presses Stop
- **THEN** the CLI's turn SHALL be interrupted, and the parked message SHALL NOT be written

#### Scenario: a cron fires right after the result
- **GIVEN** a claude-code chat with an armed cron, whose fire the CLI holds until the turn's `result`
- **WHEN** the queue leaves on that `result` and the CLI starts the cron's turn before its `system/init` is out
- **THEN** the message SHALL wait for the cron turn's `result` before reaching stdin
- **AND** a queued wake that opens no turn SHALL hold it no longer than the recorded gap (2 s)

#### Scenario: the server restarts in the middle of a turn
- **GIVEN** a queued message and a turn interrupted by a restart
- **WHEN** the window reconnects before the boot has reattached or resumed that turn
- **THEN** the session SHALL be open until the boot has decided about it, and the message SHALL leave after the resumed turn

### Requirement: CHAT-QUEUE-08 — A sender that asks to steer joins the running turn at its next boundary

An exception to CHAT-QUEUE-07, opt-in per request. A `POST /api/chat` with
`steer: true` on a session whose running turn is native (the `topics` runtime)
SHALL be answered 202 with a steer id instead of `stream_in_flight`. The turn
SHALL read the message at its next round boundary (after the tool results,
before the next model call, never on the last allowed round) as the person's
words. The person's row SHALL be written when the turn reads it, under the
sender's idempotency key, with its author, marked as steered into that turn's
row: the resume sweep SHALL NOT read it as unanswered, and a history rebuilt
from the database SHALL place it before that turn's answer.

Nothing SHALL be lost or read twice. A message the turn never read SHALL go as
a turn of its own once the session is free, with the same key, author and
sender kind, unless the chat was archived meanwhile. A person's Stop SHALL hold
it instead (Stop stops): it stays in the chat's line, on disk, and the chat's
next turn carries it. A held message SHALL open no turn by itself, after a server
restart too. A turn cut after a message
was steered into it SHALL be resumed as if that row were not there; the same
holds wherever "the person's last row" is read: a turn adopted after a restart
keeps writing into its own row, a resent row keeps its marks, and Retry resends
what opened the turn. A detached turn that may have
read it, whose journal ended before saying so, SHALL leave it `unknown` for the
sender to decide. A resend under the same key while the message waits SHALL get
the same steer id. `GET /api/chat/steer?sessionKey=&id=` SHALL say what became
of it (pending, taken, returned, held, unknown, failed) and, once written, its
row id. Without `steer: true` CHAT-QUEUE-07 applies unchanged.

A running claude-code turn SHALL take the message too: it is written on the
CLI's stdin during the turn, with the note of its `@` mentions, and read at the next tool boundary, and it counts as
taken only when the CLI says `command_lifecycle started`. One the CLI has not
started when the turn ends SHALL be taken back (`cancel_async_message`) and go
as a turn of its own. A running turn that takes no messages (a turn the CLI
opened by itself, another provider) SHALL NOT refuse it: the message is held as
in CHAT-QUEUE-09 and answered 202 `queued`.

#### Scenario: Taken at the next round
- **GIVEN** a native turn running a tool
- **WHEN** a message arrives with `steer: true`
- **THEN** the answer is 202, and the next model call carries the message after the tool result
- **AND** the person's row is written then, under the sender's key

#### Scenario: Taken by a claude-code turn between two tools
- **GIVEN** a claude-code turn with two tool calls
- **WHEN** a message arrives with `steer: true` during the first
- **THEN** it is read before the turn ends, once, and its row is in the chat

#### Scenario: Not taken before the turn ends
- **GIVEN** a steered message the turn never read
- **WHEN** the turn ends without a Stop
- **THEN** the message is sent as a turn of its own, with the same key and author

#### Scenario: Stop holds it
- **GIVEN** a steered message the turn never read
- **WHEN** the person presses Stop
- **THEN** the message is held, not sent
- **AND** after a server restart it is still in line and no turn has started
- **AND** the chat's next turn carries it, once

#### Scenario: A resend while it waits
- **GIVEN** a steered message still waiting
- **WHEN** the sender resends it under the same key
- **THEN** it gets the same steer id and the model reads the message once

#### Scenario: The steered row stays answered
- **GIVEN** a steered message the turn read
- **WHEN** the server restarts, or the history is rebuilt from the database
- **THEN** the resume sweep does not resend it, and it sits before the turn's answer
- **AND** a turn still running is adopted into its own row, not into a second one after the steered row

### Requirement: CHAT-BUBBLE-01 — La bolla porta l'id del SERVER, e una riadozione non la raddoppia

Il segnaposto disegnato quando parte un turno SHALL portare l'IDENTIFICATIVO che
il server ha annunciato, non uno coniato in locale. Con due identificativi per la
stessa riga, il primo ricaricamento della storia A TURNO APERTO mostra la stessa
risposta DUE volte — una ferma e una che continua a crescere sotto.

Un ricaricamento a metà turno NON SHALL raddoppiare la risposta, e i pezzi
successivi SHALL continuare ad aggiungersi DENTRO la stessa bolla.

Una RIADOZIONE SHALL essere DICHIARATA nel segnale di apertura, e il client SHALL
SVUOTARE la bolla prima di riscriverla. Senza quel segnale la ritrasmissione si
SOMMA a ciò che c'è già — ed è la ragione per cui il segnale esiste. La pulizia
NON SHALL essere fatta cancellando il corpo della riga sul database: se il turno
muore prima di rimetterla a posto, la cancellazione diventa definitiva e resta una
bolla vuota per sempre.

#### Scenario: un ricaricamento a turno aperto
- **GIVEN** un turno in corso e la storia ricaricata
- **THEN** SHALL comparire una sola risposta

#### Scenario: una riadozione dichiarata
- **GIVEN** un'apertura marcata come riadozione
- **THEN** la bolla SHALL essere svuotata prima di essere riscritta

### Requirement: CHAT-WAIT-01 — Fermo su una domanda NON è «sta lavorando»

Un turno parcheggiato su una domanda SHALL smettere di dichiararsi in lavoro: il
puntino che pulsa, la frase di fatica che ruota, il bagliore. Chi guarda legge
«sto elaborando» e aspetta, mentre la palla è sua da mezz'ora.

La riga SHALL dire che si è IN ATTESA DI UNA RISPOSTA, e il cronometro del lavoro
NON SHALL scorrere. Ricevuta la risposta, il cronometro SHALL tornare a
dichiarare il lavoro fatto.

Un turno parcheggiato SHALL CHIUDERSI VISIVAMENTE come un messaggio finito, con il
proprio conto: gettoni distinti fra rilettura e nuovi, e il costo. Un aggiornamento
PARZIALE del consumo NON SHALL azzerare un costo già noto.

Anche FUORI dalla chat il segnale SHALL dire FERMA, non «sta lavorando».

#### Scenario: parcheggiato su una domanda
- **GIVEN** un turno fermo su una domanda
- **THEN** la riga SHALL dire che aspetta, e il cronometro NON SHALL scorrere

#### Scenario: il segnale fuori dalla chat
- **GIVEN** lo stesso turno
- **THEN** il segnale esterno SHALL dire «ferma»

#### Scenario: sul telefono il conto non copre l'obiettivo
- **GIVEN** a 390 e a 700 di larghezza (e in ogni pannello stretto, non solo sotto un breakpoint) una chat con obiettivo e un turno parcheggiato col suo conto
- **THEN** la striscia del conto SHALL andare a capo dentro la propria riga, e il suo riquadro NON SHALL intersecare la barra dell'obiettivo sotto

### Requirement: CHAT-BANNER-01 — Un messaggio genera UN banner, anche con due finestre aperte

Un avviso nato da un frame diffuso a TUTTE le finestre SHALL produrre UN SOLO
banner, non uno per finestra. L'effetto che lo ascolta è montato una volta per
finestra, quindi due finestre aperte producevano due avvisi per lo stesso
messaggio — e nessun cancello poteva risolverlo, perché in ogni finestra sono
tutte vere contemporaneamente.

Il silenziamento di un discorso SHALL valere per TUTTE le finestre.

Con l'applicazione APERTA la preferenza su chi parla SHALL produrre UNA voce
sola — quella di sistema oppure quella nella pagina — MAI entrambe. I comandi
d'azione SHALL essere gli STESSI nelle due forme.

#### Scenario: due finestre aperte
- **GIVEN** lo stesso messaggio diffuso a entrambe
- **THEN** SHALL comparire un solo banner

#### Scenario: un discorso silenziato
- **GIVEN** il silenziamento attivo
- **THEN** nessuna finestra SHALL mostrare il banner

### Requirement: CHAT-DIALOG-01 — Una conferma NON congela il resto dell'applicazione

Le conferme SHALL essere disegnate DENTRO l'applicazione e NON SHALL usare il
dialogo modale del sistema: quello CONGELA il filo della vista finché non lo si
chiude a mano — chat in streaming ferme, cronometri fermi, l'applicazione in
ostaggio.

Con una conferma aperta, un turno accanto SHALL CONTINUARE a scrivere e il suo
cronometro SHALL avanzare.

Annullare SHALL essere possibile da tastiera e NON SHALL eseguire l'azione.

#### Scenario: una conferma aperta
- **GIVEN** un turno in streaming e una conferma a schermo
- **THEN** il turno SHALL continuare e il cronometro SHALL avanzare

#### Scenario: annullare
- **GIVEN** la conferma annullata
- **THEN** l'azione NON SHALL essere eseguita

### Requirement: CHAT-LAYOUT-01 — La chat si MISURA: varchi, allineamenti, contrasto e bersagli

La geometria della conversazione SHALL essere MISURATA, non guardata: sono cose
che a occhio si giudicano male, e uno scatto non le prenderebbe.

La bolla dei propri messaggi SHALL essere un grigio di sistema, non il colore del
marchio, e SHALL raggiungere il contrasto minimo.

Sotto l'ultima risposta SHALL restare SEMPRE un varco, anche quando l'area di
scrittura CAMBIA ALTEZZA: misurato prima del rimedio, bastava che si RESTRINGESSE
perché il varco andasse a zero.

Le strisce sopra il campo SHALL essere allineate FRA LORO e col campo.

Il comando che riporta in fondo SHALL essere centrato sulla colonna, non appeso
al bordo.

La chat VUOTA SHALL mostrare a schermo le scelte del discorso — chi risponde e con
quale modello — e sotto una soglia di altezza NON SHALL mostrarle affatto. La
verifica SHALL guardare il DOCUMENTO: provare la funzione che compone la stringa
lascia scoperto il caso in cui il componente non la disegna mai.

Il testo SHALL passare DIETRO il campo di scrittura, che ha il suo fondo pieno, senza
sfumare (30/12), e a NESSUNA posizione di scorrimento SHALL vedersi dentro il campo o
sotto di lui: né nel margine né nella fascia dell'indicatore.

La misura SHALL essere accompagnata da una CONTROPROVA che inietta i difetti
apposta: un misuratore che non si è visto fallire non misura.

Le violazioni gravi di accessibilità SHALL essere ZERO.

#### Scenario: l'area di scrittura si restringe
- **GIVEN** il campo che cambia altezza
- **THEN** il varco sotto l'ultima risposta SHALL restare

#### Scenario: la controprova
- **GIVEN** difetti iniettati di proposito
- **THEN** il misuratore SHALL segnalarli tutti

### Requirement: CHAT-DOOR-01 — Un turno concorrente si ferma alla PORTA, prima di scrivere in chat

Una seconda richiesta di turno sulla STESSA sessione SHALL essere fermata con un
CONFLITTO alla porta, PRIMA che il messaggio venga scritto in chat. Senza il
cancello entrambe arrivano ad aprire uno stream, il secondo SOVRASCRIVE la voce
del primo, e la chiusura del primo turno chiude il secondo.

Una sessione LIBERA SHALL passare, e uno stream su un'ALTRA sessione NON SHALL
bloccare questa.

La forma di RIADOZIONE SHALL essere ESENTE dal cancello e SHALL entrare con
l'elenco dei messaggi VUOTO: è il suo formato, non un errore. Rifiutarla come
malformata produce un corpo strutturato che chi chiama consuma come se fosse uno
stream, riportando un turno mai iniziato come finito bene — misurato: nove turni
FABBRICATI, pagati, e la risposta vera mai arrivata. Un elenco vuoto SENZA
riadozione SHALL restare un rifiuto.

Una riadozione su un fornitore che NON sa riadottare SHALL essere dichiarata NON
IMPLEMENTATA, e NESSUN messaggio SHALL essere inviato.

Una chiave di messaggio RIPETUTA SHALL essere un conflitto DICHIARATO come
duplicato, e la riga NON SHALL raddoppiarsi. Chiavi diverse SHALL restare
messaggi diversi, e senza chiave il comportamento SHALL restare quello di prima.

#### Scenario: due invii sulla stessa sessione
- **GIVEN** un turno già in volo
- **THEN** il secondo SHALL essere respinto senza scrivere in chat

#### Scenario: una riadozione senza messaggi
- **GIVEN** una richiesta di riadozione con l'elenco vuoto
- **THEN** SHALL essere accettata

### Requirement: CHAT-BUBBLE-02 — Riadottare FONDE: non si perde ciò che c'era, e il verdetto vince

La ricomposizione di una riga dopo una riadozione SHALL FONDERE ciò che arriva
con ciò che c'era, e SHALL DICHIARARE se è arrivato qualcosa di nuovo.

Una ritrasmissione MUTA — la coda già chiusa — SHALL restituire il testo e
LASCIARE gli strumenti di prima: il fornitore ri-consegna solo il risultato
finale, chi ascolta non vede nessuno strumento, e la riga svuotata resterebbe
senza la domanda a schermo.

Una ritrasmissione COMPLETA SHALL far vincere gli strumenti NUOVI, senza
doppioni; una che ha PERSO gli strumenti NON SHALL sostituire quella di prima. Un
elenco ILLEGGIBILE SHALL essere CONSERVATO: nel dubbio non si butta.

La decisione «questa riga è vuota» SHALL essere presa DOPO la fusione, non prima:
un turno con decine di strumenti e molti blocchi di testo è stato etichettato
come chiuso senza produrre niente.

Il VERDETTO del turno SHALL sopravvivere anche quando si tengono i blocchi
vecchi: è l'unica cosa che spiega un fallimento della riadozione, e tenendo solo
i blocchi di prima veniva buttato. A metà strada SHALL restare il testo intero di
prima; raggiunto e superato SHALL vincere quello nuovo; alla FINE SHALL vincere il
verdetto anche se è più corto.

#### Scenario: una ritrasmissione muta
- **GIVEN** una coda già chiusa
- **THEN** gli strumenti di prima SHALL restare

#### Scenario: la riga sembra vuota
- **GIVEN** una riga svuotata prima della fusione
- **THEN** il giudizio SHALL essere dato dopo la fusione

### Requirement: CHAT-CONV-04 — Rigenerare porta le PROVE, o il modello inventa le azioni

Il percorso di rigenerazione gira SENZA strumenti su entrambi i motori, mentre il
prompt continua a descriverli: il risultato è una risposta INVENTATA, con dentro
le chiamate scritte come testo e gli esiti immaginati — nessuno di quei comandi è
mai girato.

La rigenerazione SHALL passare al modello un blocco di PROVE: le azioni davvero
eseguite col loro nome, il loro ingresso e il loro ESITO.

Un'azione SENZA esito registrato SHALL essere DICHIARATA muta, e il blocco SHALL
dire di NON darne per scontato il risultato. L'esito SHALL essere cercato anche
nella copia secondaria prima di dichiararlo assente. Un'azione FALLITA SHALL
leggersi come fallita.

Gli argomenti lunghi SHALL essere TAGLIATI dicendolo; oltre un tetto di azioni
SHALL essere detto QUANTE restano fuori, e il TOTALE SHALL restare dichiarato.

Anche SENZA prove SHALL restare la dichiarazione esplicita che il modello NON ha
strumenti in questo giro, e con le prove il VINCOLO SHALL venire PRIMA di esse.
SHALL essere detto esplicitamente di non FINGERE una chiamata.

#### Scenario: un'azione senza esito registrato
- **GIVEN** una chiamata di cui non si conosce l'esito
- **THEN** SHALL essere dichiarata muta, non data per riuscita

#### Scenario: nessuna azione da riportare
- **GIVEN** un turno senza strumenti
- **THEN** SHALL restare la dichiarazione che non ce ne sono

### Requirement: CHAT-STREAM-01 — Uno stream ORFANO si spegne da solo, e non tocca chi è vivo

Un turno il cui segnale di fine NON è mai arrivato — la connessione è caduta in
mezzo — SHALL essere riconosciuto e SPENTO: senza, l'indicatore resta acceso fino
al guardiano dei minuti lunghi o a un ricaricamento.

La riconciliazione SHALL richiedere PIÙ mancanze CONSECUTIVE, non una sola: una
sola assenza è una corsa, non una diagnosi. Uno stream che RIAPPARE SHALL azzerare
il conto.

Una sessione che il server dichiara ancora viva NON SHALL MAI essere considerata
orfana, e un invio LOCALE ancora in volo NON SHALL essere toccato nemmeno se il
server non lo conosce.

#### Scenario: la prima mancanza
- **GIVEN** un solo giro senza lo stream
- **THEN** NON SHALL essere spento

#### Scenario: un invio locale in volo
- **GIVEN** un invio non ancora noto al server
- **THEN** NON SHALL essere toccato

### Requirement: CHAT-SCROLL-01 — Il bersaglio di un salto SCADE, e un contesto parziale non lo fa esplodere

Il bersaglio di un salto a un messaggio SHALL poter essere LETTO senza
consumarlo, e CONSUMATO esplicitamente. Registrare di nuovo SHALL sostituire il
bersaglio precedente di quel discorso.

Il bersaglio SHALL SCADERE dopo un tempo; una volta RAGGIUNTO SHALL sopravvivere
una finestra di grazia breve e poi sparire, e un secondo raggiungimento NON SHALL
estendere quella finestra.

Il modulo SHALL funzionare anche con un ambiente PARZIALE: verificare che un
oggetto globale esista non basta, perché altri banchi ne installano versioni
incomplete — il risultato dipendeva da QUALI file giravano insieme, con la suite
intera verde e un sottoinsieme rosso.

#### Scenario: un contesto senza il metodo che serve
- **GIVEN** un ambiente parziale
- **THEN** la registrazione SHALL riuscire senza sollevare

#### Scenario: un bersaglio già raggiunto
- **GIVEN** un secondo raggiungimento
- **THEN** la finestra di grazia NON SHALL essere estesa

### Requirement: CHAT-WAIT-02 — Il numero grande è il LAVORO, e mentre aspetta sta FERMO

Il numero mostrato come durata di un turno SHALL essere il LAVORO, cioè il turno
MENO le attese: dieci minuti di turno di cui nove e mezzo di pausa erano un numero
vero e inutile — scorreva mentre si legge una domanda, mettendo fretta senza
informare.

Mentre si aspetta il numero NON SHALL crescere. A domanda chiusa SHALL tornare al
lavoro con le attese SOTTRATTE, e più attese nello stesso turno SHALL SOMMARSI,
compresa quella aperta. Un'attesa più lunga del turno SHALL dare lavoro ZERO, mai
negativo. Numeri sporchi NON SHALL produrre numeri sporchi.

Un turno che va avanti da molto SHALL dichiararlo: l'istante dell'ultimo strumento
si azzera a ogni chiamata, e da solo diceva pochi secondi a un turno che durava
da venti minuti. Quando l'inizio del turno NON è noto — il server è ripartito a
metà — il numero SHALL essere dichiarato APPROSSIMATO: è un MINIMO, non la verità.

Sotto il minuto i SECONDI sono l'informazione: un pavimento a un minuto mostrava
un minuto a un turno di tre secondi, proprio dove il numero serve più preciso.
Sopra il minuto SHALL tornare il formato compatto, e NON SHALL essere mostrato
uno zero.

L'istante attuale SHALL arrivare come ARGOMENTO: è ciò che impedisce a queste
funzioni di congelarsi, e le tre copie che hanno sostituito lo leggevano dentro il
disegno.

Per ogni soggetto SHALL esserci UNA sola voce di tempo: o lavora, o ha finito.

#### Scenario: mezz'ora di attesa dentro il turno
- **GIVEN** un turno lungo con una lunga attesa
- **THEN** il numero SHALL essere il solo lavoro

#### Scenario: l'inizio del turno non è noto
- **GIVEN** un server ripartito a metà turno
- **THEN** il numero SHALL essere dichiarato approssimato

### Requirement: CHAT-TOOL-05 — Un corpo lungo si taglia DICENDOLO, e la misura resta quella vera

Il corpo di una scheda di strumento SHALL essere TAGLIATO oltre un budget, e il
taglio SHALL essere DICHIARATO. La lunghezza REALE SHALL restare disponibile: è
la differenza fra «questo è tutto» e «questo è quanto te ne mostro».

Un corpo ESATTAMENTE al budget NON SHALL essere considerato in eccesso.

Chi chiama SHALL poter imporre il proprio budget.

Le misure in byte SHALL cambiare unità a soglie coerenti.

#### Scenario: un corpo esattamente al budget
- **GIVEN** una lunghezza pari al limite
- **THEN** NON SHALL essere dichiarato tagliato

#### Scenario: un corpo oltre il budget
- **GIVEN** una lunghezza superiore
- **THEN** SHALL essere tagliato, e la lunghezza vera SHALL restare

### Requirement: CHAT-BUBBLE-03 — Fermare un turno PRIMA che dicesse qualcosa non lascia una bolla vuota

Fermare una risposta PRIMA che il modello abbia prodotto qualcosa SHALL SCARTARE
il segnaposto creato all'inizio, non finalizzarlo: finalizzato produce una bolla
VUOTA che sopravvive a ogni ricaricamento — nel database se ne contavano decine
nei giorni di lavoro intenso.

Mezza frase È lavoro: la bolla SHALL restare, finalizzata. Anche il solo
RAGIONAMENTO conta, e una chiamata di strumento fatta è roba fatta anche senza una
parola scritta.

Scartare una RIGENERAZIONE SHALL rimettere il ramo attivo su quello buono: nessun
puntatore appeso.

#### Scenario: si ferma prima della prima parola
- **GIVEN** nessun contenuto prodotto
- **THEN** il segnaposto SHALL essere scartato

#### Scenario: solo una chiamata di strumento
- **GIVEN** nessun testo ma uno strumento eseguito
- **THEN** la bolla SHALL restare

### Requirement: CHAT-COMPACT-02 — Il riassunto della compattazione si SEPARA dalla prosa

Il corpo di un messaggio che porta il riepilogo automatico della compattazione
SHALL essere spezzato in due: la prosa vera, che resta visibile, e il riepilogo,
che diventa richiudibile. È il cancello che tiene ventiquattro chilobyte di
riepilogo fuori dalla conversazione.

Un messaggio interamente di riepilogo SHALL lasciare la prosa VUOTA e il riepilogo
intero. Prosa seguita dal riepilogo SHALL produrre entrambi, ciascuno per intero.

Senza preambolo il testo SHALL passare INTATTO e il riepilogo SHALL essere assente
— non una stringa vuota, che è un riquadro richiudibile senza niente dentro. Un
testo vuoto NON SHALL produrre nessun riepilogo.

#### Scenario: un messaggio tutto di riepilogo
- **GIVEN** un corpo che è solo il riepilogo
- **THEN** la prosa SHALL essere vuota e il riepilogo SHALL essere il testo

#### Scenario: un messaggio normale
- **GIVEN** un corpo senza riepilogo
- **THEN** SHALL passare intatto, senza riepilogo

### Requirement: CLEAR-01 — Lo svuotamento rapido vale solo dove non c'è niente da perdere

Lo svuotamento SHALL essere permesso su un thread del tutto vuoto, su quello col
SOLO primo messaggio della persona, e col SEGNAPOSTO vuoto — che è il caso per cui
la scorciatoia esiste.

SHALL essere RIFIUTATO quando l'assistente ha prodotto qualcosa, e in particolare
su un turno AGENTICO: nessuna prosa, ma strumenti eseguiti è lavoro. SHALL essere
rifiutato su un SECONDO turno della persona — è la regressione che cancellava la
cronologia — e su un thread lungo.

SHALL essere rifiutato quando la sessione ha righe FUORI dal ramo attivo: ciò che
non si vede da qui è comunque roba.

Un conteggio di sessione che COINCIDE col ramo attivo NON SHALL cambiare niente, e
un conteggio PIÙ PICCOLO del ramo attivo NON SHALL fingere righe nascoste.

Un turno della persona con due risposte dell'assistente — cioè due rami — SHALL
essere rifiutato.

#### Scenario: un turno agentico senza prosa
- **GIVEN** un turno che ha eseguito strumenti senza scrivere
- **THEN** lo svuotamento SHALL essere rifiutato

#### Scenario: righe fuori dal ramo attivo
- **GIVEN** una sessione con rami non visibili da qui
- **THEN** lo svuotamento SHALL essere rifiutato

### Requirement: EMPTYTURN-01 — Un turno che non ha prodotto niente non resta in chat

Il segnaposto appena creato SHALL essere riconosciuto VUOTO — è la riga che
restava in chat quando si premeva stop subito — e lo SPAZIO BIANCO NON SHALL
valere contenuto.

SHALL essere TENUTO tutto ciò che è lavoro: mezza frase, il solo ragionamento
senza testo, una chiamata a uno strumento anche senza testo, dei blocchi, dei
media. Array serializzati VUOTI SHALL valere quanto l'assenza.

**Una colonna ILLEGGIBILE NON SHALL essere scambiata per vuota**: nel dubbio si
tiene, perché cancellare è irreversibile.

Un messaggio della persona NON SHALL passare da qui.

Le sentinelle che la riga di comando emette al posto di una risposta — la frase
che dice che nessuna risposta era richiesta, e quella che dichiara nessun
contenuto — SHALL valere VUOTO, spazi attorno compresi. Ma se quel turno ha
prodotto LAVORO SHALL restare, e PARLARE di una sentinella NON SHALL essere
emetterla.

#### Scenario: il segnaposto dopo uno stop immediato
- **GIVEN** un turno interrotto prima di qualunque contenuto
- **THEN** SHALL essere riconosciuto vuoto

#### Scenario: una colonna illeggibile
- **GIVEN** un contenuto che non si riesce a interpretare
- **THEN** NON SHALL essere trattato come vuoto

### Requirement: LEAN-01 — La stessa stringa non si scrive due volte sulla riga

Il risultato di una chiamata SHALL essere lasciato cadere quando il dettaglio
porta GIÀ la stessa identica stringa, anche quando la copia sta un livello più
sotto.

SHALL essere TENUTO quando il dettaglio dice qualcos'altro — una conferma non è il
contenuto — quando la copia è solo un PEZZO e non il tutto, e quando il dettaglio
MANCA, perché lì è il risultato la ricaduta di chi disegna.

NON SHALL essere guardato oltre il secondo livello: una copia troppo in fondo NON
autorizza il taglio.

Un risultato vuoto o non testuale SHALL essere lasciato stare, e senza niente da
togliere SHALL tornare lo STESSO riferimento — così chi confronta per identità non
ridisegna.

Dentro i blocchi SHALL valere la stessa regola, e il resto del blocco NON SHALL
muoversi. L'originale NON SHALL essere mutato.

Sulla riga scritta a disco il testo duplicato SHALL comparire UNA volta sola, la
colonna assente SHALL restare assente — e assente NON SHALL diventare vuoto — e
NIENTE SHALL andare perso: un risultato che non è una copia resta.

La rilettura SHALL prendere il risultato quando c'è, e il campo di testo del
dettaglio quando non c'è.

#### Scenario: la copia sta tre livelli sotto
- **GIVEN** una copia oltre il secondo livello
- **THEN** il risultato NON SHALL essere tagliato

#### Scenario: niente da togliere
- **GIVEN** una chiamata senza duplicati
- **THEN** SHALL tornare lo stesso riferimento

### Requirement: COMPACT-DIV-01 — Il separatore sopravvive alla riga che lo portava

Da quando la compattazione chiude davvero il proprio turno, quel turno finalizza
una riga dell'assistente COMPLETAMENTE VUOTA: una compattazione non produce
testo, e il suo esito è il separatore, che vive in una tabella sua.

La riga vuota SHALL essere SCARTATA, e il marcatore SHALL RI-ANCORARSI al
messaggio precedente: scartare la riga senza ri-ancorare il marcatore perde il
separatore, che è l'unica cosa che quel turno ha prodotto.

Un turno di compattazione che HA prodotto qualcosa NON SHALL essere scartato.

#### Scenario: una compattazione senza testo
- **GIVEN** un turno di sola compattazione
- **THEN** la bolla SHALL sparire e il separatore SHALL restare

#### Scenario: una compattazione con del testo
- **GIVEN** un turno che ha prodotto contenuto
- **THEN** NON SHALL essere scartato

### Requirement: MSGOWN-01 — Ogni scrittore possiede i PROPRI campi, e non sbianca quelli degli altri

Il difetto: la conversazione scorreva e poi il messaggio spariva. La causa era
una scrittura condivisa che sovrascriveva testo, ragionamento e strumenti DIRETTAMENTE,
e ogni scrittore li ri-persisteva TUTTI dalla propria istantanea — così la
scrittura di un risultato di strumento cancellava il testo appena trasmesso.

Una scrittura di RISULTATO NON SHALL MAI sbiancare il testo trasmesso, e una
scrittura di TESTO NON SHALL sbiancare lo stato degli strumenti. La finalizzazione
SHALL preservare entrambi — mai una bolla vuota — e una scrittura di solo
controllo NON SHALL sbiancare il corpo.

La chiusura del flusso SHALL marcare uno strumento rimasto appeso, SHALL lasciare
intatti quelli già conclusi, e SHALL SPEGNERE anche una domanda rimasta a
schermo: un pannello vivo su un turno morto promette una risposta che non arriverà.

Un marcatore di scadenza SHALL scrivere il testo PRESERVANDO la cronologia degli
strumenti. Un turno di SOLI blocchi NON SHALL essere scartato come vuoto.

Un turno SPONTANEO SHALL riprendere il cartello che lo precede: la stessa bolla,
col corpo pulito e il turno vivo. Una risposta VERA NON SHALL toccarlo: SHALL
nascere una riga NUOVA. Un turno che aveva prodotto degli strumenti NON SHALL
essere riusato. Su una sessione vuota SHALL essere creato e basta.

Alla riadozione dopo un ricaricamento SHALL essere RIUSATA la riga parziale
sopravvissuta, IN PLACE, conservandone il corpo e ricostruendo pulito — nessun
turno doppio, nessun fantasma. Se la gamba di riadozione muore prima di
finalizzare, la riga SHALL restare com'era. Un replay MUTO NON SHALL portare via
il pannello. Quando NIENTE è sopravvissuto — l'ultimo messaggio è già finalizzato,
o la sessione è vuota — SHALL essere creata una riga NUOVA.

#### Scenario: un risultato di strumento durante lo streaming
- **GIVEN** una scrittura di risultato mentre il testo arriva
- **THEN** il testo NON SHALL essere sbiancato

#### Scenario: una riadozione che muore prima di finalizzare
- **GIVEN** la gamba interrotta
- **THEN** la riga SHALL restare com'era

### Requirement: HISTBUILD-01 — La storia consegnata al fornitore è quella ATTIVA, senza i turni a metà

La storia SHALL essere costruita dal ramo ATTIVO persistito, come una sequenza
senza stato, e SHALL restituire un elenco VUOTO quando non ci sono messaggi.

SHALL essere ESCLUSO ciò che non è una risposta: i turni PARZIALI ancora in volo,
le buste di contesto, e i messaggi che restano vuoti dopo la ripulitura.

L'esclusione dell'ULTIMO SHALL funzionare — così il turno appena aggiunto non
viene duplicato — e su un ingresso vuoto SHALL essere un non-fare, senza cadere.

Il limite SHALL tenere i turni PIÙ RECENTI, e insieme all'esclusione dell'ultimo
SHALL prima escludere e poi limitare: l'ordine inverso taglia un turno in più.

L'ORDINE SHALL essere preservato attraverso tutti i filtri.

#### Scenario: un turno parziale in volo
- **GIVEN** una risposta ancora in streaming
- **THEN** NON SHALL entrare nella storia

#### Scenario: limite ed esclusione dell'ultimo insieme
- **GIVEN** entrambi richiesti
- **THEN** SHALL essere prima escluso l'ultimo, poi applicato il limite

### Requirement: CHAT-COMPACT-03 — Il riepilogo si RICHIUDE, e la prosa prima resta visibile

Nell'interfaccia il riepilogo automatico della compattazione SHALL essere
RICHIUSO, la prosa che lo precede SHALL restare VISIBILE, e il riepilogo SHALL
espandersi al gesto.

#### Scenario: un messaggio con prosa e riepilogo
- **GIVEN** un turno che porta entrambi
- **THEN** la prosa SHALL restare visibile e il riepilogo SHALL essere richiuso

### Requirement: CHAT-COMPACT-04 — Il contesto pieno non uccide la chat

Una conversazione che riempie la finestra del modello SHALL continuare a
rispondere. Il rifiuto «prompt is too long» NON SHALL essere trattato come un
guasto del provider: porta con sé il conteggio ESATTO dei token di una
richiesta che abbiamo mandato noi, e quel numero SHALL essere usato per
correggere la stima e rifare il turno da solo.

La stima dei token NON SHALL restare un'assunzione. Il rapporto fra caratteri e
token SHALL essere CALIBRATO su quanto l'interfaccia del modello dichiara di
aver contato, e un rapporto misurato NON SHALL mai essere più generoso di
quello assunto: dichiarare più spazio di quanto ce ne sia è l'errore che uccide
la conversazione, mentre dichiararne di meno costa solo una compattazione
anticipata.

La compattazione SHALL alleggerire anche gli ARGOMENTI delle chiamate vecchie,
non i soli risultati: il risultato di una scrittura è una riga, il suo
argomento è il file intero.

Quando alleggerire non basta a raggiungere il bersaglio, i turni PIÙ VECCHI
SHALL essere tagliati, così che una compattazione non possa dichiararsi
riuscita lasciando una richiesta che l'interfaccia rifiuta. La richiesta
iniziale SHALL sopravvivere, con l'indicazione di quanto è stato tolto.

Mentre tutto questo accade la chat SHALL dirlo con una frase leggibile, e la
resa — se dopo un numero limitato di tentativi la conversazione ancora non
entra — SHALL spiegare cosa fare, non mostrare il corpo dell'errore.

#### Scenario: il contesto pieno non uccide la chat
- **GIVEN** una conversazione che sfora il tetto della finestra
- **WHEN** l'interfaccia del modello rifiuta la richiesta perché troppo lunga
- **THEN** la conversazione SHALL essere compattata sul conteggio dichiarato
- **AND** il turno SHALL ripartire da solo e ricevere una risposta
- **AND** in chat SHALL comparire una frase leggibile, non un errore di rete

#### Scenario: la stima si corregge da sola
- **GIVEN** un giro concluso di cui si conosce il prompt contato
- **THEN** la soglia SHALL essere valutata su quel rapporto misurato

#### Scenario: quando non si sblocca
- **GIVEN** una conversazione che non entra nemmeno dopo le ricompattazioni
- **THEN** SHALL essere detto cosa fare, e NON SHALL essere ritentato all'infinito

### Requirement: DURAB-CHAT-01 — Cosa sopravvive a un ricaricamento, e cosa DEVE non sopravvivere

Questo repo misura il peso del pacchetto, la latenza delle rotte, i fotogrammi
chiesti a riposo e i millisecondi fra il gesto e l'inchiostro. Nessuna di quelle
misure dice se, ricaricando, si ritrova il lavoro dov'era.

Il TESTO non ancora spedito del campo di scrittura SHALL restare, e un ALLEGATO
SHALL restare insieme al testo che lo accompagna.

**La posizione di scorrimento della chat NON SHALL restare**, ed è una decisione
dichiarata: ricaricando si torna dove la conversazione è ADESSO, non dove si stava
leggendo.

#### Scenario: testo e allegato non spediti
- **GIVEN** un ricaricamento della pagina
- **THEN** entrambi SHALL essere ancora lì

#### Scenario: la posizione di scorrimento
- **GIVEN** un ricaricamento
- **THEN** NON SHALL essere ripristinata

### Requirement: CHAT-MEDIA-01 — Un'immagine si disegna DOVE è dichiarata, e il marcatore non si legge mai

Un allegato viaggia dentro il testo di un messaggio come marcatore
(`MEDIA:<percorso>`, e le due forme `[Attached file: …]` / `[Voice message: …]`).
Il sistema SHALL trasformare ogni marcatore in un media NEL PUNTO in cui compare
nel testo, e SHALL NOT mostrare all'utente il marcatore come prosa.

Il vincolo di posizione è una regola sola e senza casi particolari, ed è ciò che
rende possibili due cose diverse con lo stesso meccanismo: quello che il server
appende a fine turno (`updateLastMessageWithMedia`: una scansione di
`~/.topics/media` per `mtime`, che nessun agente ha dichiarato) sta in coda
all'ultimo blocco, quindi esce in coda; quello che un agente scrive in mezzo
alla propria risposta esce in mezzo, che è l'unico modo di mostrare
un'immagine nel momento in cui serve.

Il messaggio SHALL essere ripulito sulla superficie che viene DIPINTA. Un
messaggio con timeline si disegna dai `blocks`, non da `content`: pulire solo
`content` lascia il marcatore a schermo pur avendo la galleria giusta.

Una superficie SHALL NOT disegnare due volte lo stesso media: ciò che i blocchi
hanno già reso in linea non torna nella galleria di coda.

#### Scenario: il marcatore appeso dal server a fine turno
- **GIVEN** un turno che ha prodotto due immagini in `~/.topics/media`
- **AND** il server le ha appese in coda all'ultimo blocco di testo del messaggio
- **WHEN** il messaggio viene disegnato
- **THEN** le due immagini compaiono in fondo al messaggio
- **AND** nessun percorso `MEDIA:` è leggibile come testo

#### Scenario: l'agente mostra un'immagine a metà del discorso
- **GIVEN** un blocco di testo che dice «prima era così», poi un marcatore, poi «e dopo così», poi un secondo marcatore, poi una conclusione
- **WHEN** il messaggio viene disegnato
- **THEN** le parti si susseguono nell'ordine scritto: prosa, immagine, prosa, immagine, prosa
- **AND** nessuna delle due immagini viene rimandata in fondo

#### Scenario: un blocco che contiene SOLO marcatori
- **GIVEN** un blocco di testo formato dal solo marcatore di un'immagine
- **WHEN** il messaggio viene disegnato
- **THEN** l'immagine compare
- **AND** non resta una bolla di testo vuota al suo posto

#### Scenario: una parola che comincia per MEDIA non è un marcatore
- **GIVEN** un messaggio che nomina un identificatore come `MEDIALIBRARY`
- **WHEN** il messaggio viene disegnato
- **THEN** la parola resta nel testo intatta
- **AND** non viene creato nessun media

### Requirement: NATIVE-CTX-01 — il runtime nativo riceve le regole globali dell'utente

Quando un turno è servito dal provider `topics` e `~/.claude/CLAUDE.md` esiste, il
contesto DEVE contenerne il testo, con un livello di import `@percorso` espanso. Con
qualunque altro provider quel blocco NON DEVE essere inviato (la CLI lo carica da sé).

#### Scenario: le regole arrivano al nativo
- **GIVEN** un topic sul provider `topics` e un `~/.claude/CLAUDE.md` che contiene «trash > rm»
- **WHEN** l'utente manda un messaggio
- **THEN** il modello può citare quella regola senza usare tool

#### Scenario: non si paga due volte su claude-code
- **GIVEN** un topic sul provider `claude-code`
- **WHEN** si assembla il payload
- **THEN** il blocco `user:CLAUDE.md` non compare fra gli slot inviati

### Requirement: NATIVE-SKILL-01 — elenco in contesto, corpo a richiesta

Il contesto di un turno nativo DEVE elencare le skill installate (nome + descrizione,
descrizione troncata a 180 caratteri) e NON DEVE contenerne il corpo. Il corpo si ottiene
col tool `skill`, che accetta solo nomi validi e risolti dentro le cartelle note.

#### Scenario: una skill dietro un symlink è installata
- **GIVEN** `~/.claude/skills/x` è un link a una cartella con dentro `SKILL.md`
- **THEN** `x` compare nell'elenco

#### Scenario: il tool rifiuta un nome che esce dalle cartelle note
- **WHEN** si chiama `skill` con `../../../etc/passwd`
- **THEN** torna un errore leggibile, non il contenuto di un file

### Requirement: NATIVE-EFFORT-01 — l'effort del topic diventa thinking

Un turno nativo DEVE tradurre l'effort (topic, altrimenti impostazione globale) in
`thinking.budget_tokens`, e `max_tokens` DEVE restare maggiore del budget. L'effort
`low` NON DEVE abilitare il thinking.

Dal 03/09/2026 la traduzione dipende dalla GENERAZIONE del modello: sulla
famiglia 5 (e su Opus e Sonnet 4.6 e successivi) l'effort viaggia come
`thinking: {type: "adaptive"}` più `output_config.effort`, senza
`budget_tokens`, e `low` resta un pensiero; la tabella dei budget vale per i
modelli precedenti, dove `low` continua a non abilitare il thinking. La forma
del corpo della richiesta è NATIVE-SHAPE-01.

#### Scenario: high
- **GIVEN** effort `high`
- **THEN** la richiesta porta un budget di thinking > 1024 e `max_tokens` > budget

### Requirement: NATIVE-SHAPE-01 — What the native loop puts in the request body

The request the native runtime sends to the API SHALL carry, when nobody set an
output cap, a `max_tokens` equal to the CLI catalogue default (64000), not half
of it. A cap passed by the caller SHALL be honoured. On a model that takes a
thinking budget the cap SHALL be raised above the budget, and the budget SHALL
NOT be cut to fit the cap.

The model id SHALL reach the API bare: the `[1m]` suffix is a convention of
this app for the long window and SHALL be stripped before the request leaves,
the thinking configuration being decided on the bare id.

A tool result SHALL enter the history cut to a head and a tail, with a notice
between them that says how many characters were left out and how to read a
slice, so that two large reads in one round cannot push the context past its
window and repeat the same 400 on every later turn of the session.

> **Why.** None of this was visible from the outside, because the body was
> never asserted on, only the stream that came back. Measured on 2026-09-03: a
> `max_tokens` of 16384 meant a single `write_file` above ~16k tokens of output
> could never succeed here while it did on the CLI; the effort tier became a
> fixed `budget_tokens` for EVERY model, which the 5 family rejects; two 400k
> reads in one round were enough to push a 200k window past its limit for the
> rest of the session.

#### Scenario: no cap set
- **GIVEN** a turn with no `maxTokens` option
- **THEN** the body carries `max_tokens: 64000`

#### Scenario: a cap under the thinking budget
- **GIVEN** a legacy model, effort `high` and a caller cap of 8000
- **THEN** the body carries the 10000-token budget and a `max_tokens` above it

#### Scenario: the long window
- **GIVEN** the model `claude-sonnet-5[1m]`
- **THEN** the body names `claude-sonnet-5` and its thinking is `adaptive`

#### Scenario: a huge tool result
- **GIVEN** a `read_file` whose output exceeds the per-result budget
- **THEN** the history holds its head and its tail, with the omission notice between them

### Requirement: CODEX-MODEL-01 — A Codex turn never inherits a model the account cannot use

When a Codex turn names no model, and the default in `~/.codex/config.toml` is
not in the account's model catalog, the turn SHALL name the first model the
catalog lists instead. With an empty catalog the CLI's own default SHALL stand.

> **Why.** On 2026-09-23 `config.toml` said `gpt-6-sol`, absent from the
> account's catalog, and every Topics turn without an explicit model died with
> 400 "The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT
> account".

#### Scenario: stale default
- **GIVEN** `model = "gpt-6-sol"` and a catalog of `gpt-6-astra`, `gpt-5.5`
- **THEN** the turn runs with `--model gpt-6-astra`

### Requirement: NATIVE-UA-01 — The native runtime declares a CLI version the API accepts

The `user-agent` the native runtime sends to Anthropic, on messages and on the
OAuth refresh, SHALL name the highest Claude Code version installed on the
machine, and SHALL never name one below the floor known to be accepted by every
current default model.

> **Why.** The API enables models by the CLI version the user-agent declares.
> It was a literal `claude-cli/2.1.0`, and on 2026-09-23 `claude-opus-5-5`, the
> default, answered 400 "Claude Code 2.1.0 does not support this model; version
> 2.1.280 or newer is required", while 2.1.280 got a 200 on the same token.

#### Scenario: no CLI installed
- **GIVEN** no `~/.local/share/claude/versions` directory
- **THEN** the user-agent names the floor version

#### Scenario: a newer CLI installed
- **GIVEN** versions `2.1.280` and `2.1.1000` installed
- **THEN** the user-agent names `2.1.1000`

### Requirement: CHAT-NTOOL-01 — Il piano del turno esiste anche senza la CLI

Il runtime nativo SHALL offrire uno strumento per scrivere la lista di cose da
fare del turno, e SHALL emetterlo nella forma che il client già disegna: una
chiamata di nome `todo_write` che porta `todos` come elenco di
`{ content, status, activeForm? }` con `status` in `pending | in_progress |
completed`. La chiamata NON SHALL toccare il disco né eseguire alcunché: il suo
risultato è la lista nel trascritto, da cui discendono la card e la striscia
appiccicata sopra il compositore (TODO-01).

Lo strumento SHALL rifiutare una forma che renderebbe una card vuota o muta
(elenco assente o vuoto, `content` vuoto, `status` sconosciuto) con un messaggio
che nomina il valore ricevuto e i valori buoni. SHALL rispondere, quando accetta,
con il conteggio per stato. Più di un passo `in_progress` SHALL essere segnalato
e NON SHALL essere rifiutato.

Lo strumento SHALL essere concesso anche al livello di autonomia `ask`: quella
modalità chiede di proporre un piano, e negarle lo strumento del piano lo
ridurrebbe a prosa che nessuna parte dell'interfaccia mostra.

La MISURA di questa requirement è la striscia sopra il compositore: su una
sessione nativa che sta lavorando a un compito di tre o più passi, deve essere
piena come su una sessione CLI, non vuota.

#### Scenario: La lista arriva alla striscia, non solo al trascritto
- **GIVEN** una chat servita dal runtime nativo
- **WHEN** il modello chiama `todo_write` con tre voci, una `in_progress`
- **THEN** la chiamata è riconosciuta come `detail.type = 'todo'` al confine
  dello stream (nessun JSON grezzo a schermo)
- **AND** la striscia sopra il compositore mostra la voce in corso e il conteggio

#### Scenario: Una lista che renderebbe una card vuota non passa
- **GIVEN** un turno nativo
- **WHEN** il modello chiama `todo_write` con `todos: []`, oppure con una voce
  dal `content` vuoto
- **THEN** il risultato è un errore leggibile, non una card vuota in chat
- **AND** il turno prosegue (l'errore torna come risultato del tool, non come
  eccezione)

#### Scenario: Uno stato inventato dice quali sono quelli buoni
- **GIVEN** un turno nativo
- **WHEN** una voce arriva con `status: "quasi"`
- **THEN** il messaggio d'errore nomina `"quasi"` e i tre stati ammessi
- **AND** nessuna parte della lista viene mostrata a metà

#### Scenario: Due passi in corso si segnalano, non si rifiutano
- **GIVEN** un turno nativo
- **WHEN** la lista arriva con due voci `in_progress`
- **THEN** la lista è accettata e mostrata
- **AND** il risultato contiene la nota che ne va tenuta una sola

#### Scenario: In «chiedi prima» il piano si scrive lo stesso
- **GIVEN** una topic con autonomia `ask`
- **WHEN** il modello chiama `todo_write`
- **THEN** la chiamata è consentita
- **AND** `write_file`, `edit_file` e `bash` restano rifiutati nello stesso turno

### Requirement: CHAT-NTOOL-02 — Un URL diventa testo leggibile, o una spiegazione

Il runtime nativo SHALL offrire uno strumento che scarica un URL e ne restituisce
il contenuto in una forma che valga i token che costa. HTML SHALL essere
convertito in markdown conservando titoli con il loro livello, elenchi come
righe, blocchi di codice con la loro indentazione e link con l'indirizzo risolto
in assoluto sulla pagina di partenza; JSON SHALL essere restituito indentato;
testo semplice intatto.

Lo strumento SHALL accettare soltanto `http` e `https`, e SHALL rifiutare ogni
altro schema PRIMA di qualunque accesso: `file:` e `data:` sarebbero una lettura
di disco arbitraria dentro un livello in cui gli strumenti di file sono murati
nella workspace. SHALL leggere il corpo con un tetto MENTRE arriva, senza mai
materializzare in memoria una risposta di dimensione arbitraria. SHALL avere un
limite di tempo, e SHALL interrompersi quando il turno viene annullato.

Ciò che non è testo SHALL essere NOMINATO (tipo e dimensione) invece di essere
restituito al modello. Una risposta di errore HTTP SHALL portare lo stato E il
corpo della spiegazione del server. Una pagina il cui contenuto è costruito in
JavaScript SHALL dichiarare che non c'è testo leggibile e perché, invece di
tornare vuota.

Lo strumento SHALL essere concesso anche al livello `ask`: è una GET senza corpo,
non scrive niente, ed è ciò che serve per proporre un piano invece di indovinarlo.

#### Scenario: Una pagina di documentazione arriva come markdown
- **GIVEN** un turno nativo
- **WHEN** il modello chiama `web_fetch` su una pagina HTML con titolo, elenco e
  un link relativo
- **THEN** il risultato contiene il titolo, i titoli interni con il loro livello
  e una riga per voce di elenco
- **AND** il link porta il suo indirizzo assoluto (seguibile con una seconda
  chiamata)
- **AND** il contenuto di `<script>` e `<style>` non compare

#### Scenario: Uno schema che uscirebbe dal perimetro non tocca la rete né il disco
- **GIVEN** un turno nativo, a qualunque livello di autonomia
- **WHEN** il modello chiama `web_fetch` con `file:///etc/passwd`
- **THEN** la chiamata è rifiutata prima di aprire alcunché
- **AND** il messaggio dice quali schemi sono ammessi e quale strumento usare per
  un file locale

#### Scenario: Un binario è nominato, non riversato addosso al modello
- **GIVEN** un URL che risponde `image/png`
- **WHEN** il modello lo chiede con `web_fetch`
- **THEN** il risultato è un errore che nomina il tipo di contenuto
- **AND** nessun byte del binario entra nel contesto

#### Scenario: Un errore HTTP porta la spiegazione del server
- **GIVEN** un URL che risponde 401 con un corpo che spiega cosa manca
- **WHEN** il modello lo chiede
- **THEN** il risultato contiene lo stato e il testo della spiegazione
- **AND** è marcato come errore, così il modello non lo legge come contenuto

#### Scenario: Una pagina dipinta dal browser lo dichiara
- **GIVEN** un URL che risponde HTML senza testo (il contenuto lo costruisce uno
  script)
- **WHEN** il modello lo chiede
- **THEN** il risultato dice che non c'è testo leggibile e che questo strumento
  non esegue JavaScript
- **AND** il modello ha di che scegliere un'altra strada invece di ripetere la
  stessa chiamata

#### Scenario: Mezzo mega non entra in un contesto
- **GIVEN** un URL che risponde 500 kB di testo
- **WHEN** il modello lo chiede con un tetto di 5.000 caratteri
- **THEN** il risultato sta dentro il tetto e dichiara di essere troncato
- **AND** il resto della risposta non viene scaricato

#### Scenario: Un turno annullato non apre la connessione
- **GIVEN** un turno il cui segnale è già annullato (spegnimento o stop
  dell'utente)
- **WHEN** viene eseguito un `web_fetch`
- **THEN** nessuna richiesta parte
- **AND** il risultato dice che il turno è stato annullato, non che la rete è
  guasta

### Requirement: CHAT-NTOOL-03 — Uno strumento che a runtime fallisce NON si dichiara

Il runtime nativo NON SHALL dichiarare al modello strumenti che, sulla macchina
in cui gira, non possono funzionare. Uno strumento dichiarato è un invito a
usarlo: quando risponde «credenziale assente» costa due giri prima che il modello
si arrenda, e il turno esce peggiore che se lo strumento non fosse mai esistito.

In particolare, e finché le condizioni qui sotto non cambiano:

- **Ricerca web.** Il runtime NON SHALL offrire un `web_search` proprio finché non
  esiste una credenziale di ricerca risolvibile (chiave in Impostazioni o
  variabile d'ambiente documentata). La capacità NON è assente dal prodotto: la
  flotta MCP nativa monta i server configurati dall'utente, quindi un server di
  ricerca configurato arriva al modello come `mcp__<server>__<tool>` senza che
  questo repository conosca nessuna chiave.
- **Sub-agente.** Il runtime NON SHALL offrire un `task` che giri DENTRO il turno
  del padre finché non ha un turno annidato sicuro (limite di PROFONDITÀ, BUDGET
  nel registro d'uso, CANALE verso la UI, PROPAGAZIONE dell'annullamento). La
  delega SHALL passare invece da `spawn_agent`, il cui figlio è una chat a sé
  sul motore (SUBAGENT-18): le quattro condizioni le ha già come ogni chat — la
  profondità dalle righe `subagents` (SUBAGENT-15), l'uso nel registro della
  sua chat, la chat stessa come canale, il suo Stop, e lo Stop del padre che
  arriva ai figli al lavoro (SUBAGENT-19). Al tetto di profondità il runtime
  NON SHALL dichiarare gli strumenti dei sotto-agenti.

Dove cambiarla: scelta 1 di `subagent-nativi`.

#### Scenario: Nessuna credenziale, nessuno strumento di ricerca dichiarato
- **GIVEN** un'installazione senza credenziale di ricerca
- **WHEN** un turno nativo compone l'elenco degli strumenti
- **THEN** nessuno strumento di ricerca proprio compare fra quelli dichiarati
- **AND** il modello risolve la ricerca con gli strumenti MCP presenti, se ce ne
  sono

#### Scenario: Nessuna ricorsione spedita per sbaglio
- **GIVEN** un turno nativo
- **WHEN** il modello cerca uno strumento per delegare DENTRO il proprio turno
- **THEN** non lo trova
- **AND** delega con `spawn_agent`, che apre una chat figlia visibile, con la sua
  profondità e il suo Stop

#### Scenario: La delega del motore è una chat figlia, non un turno annidato
- **GIVEN** una chat sul motore
- **WHEN** compone l'elenco degli strumenti
- **THEN** nessun `task` compare, e `spawn_agent` sì
- **AND** il figlio che `spawn_agent` apre è una chat legata al motore

#### Scenario: Al tetto di profondità niente delega
- **GIVEN** la chat di un nipote (profondità 2)
- **WHEN** compone l'elenco degli strumenti
- **THEN** nessuno dei cinque strumenti dei sotto-agenti compare
- **AND** una chiamata costruita a mano a `spawn_agent` è rifiutata all'esecuzione

### Requirement: CHAT-GOALLOOP-01 — `/goal` tiene la chat sull'obiettivo

Alla fine di un turno NON dispatchato, chiuso dal modello di sua iniziativa
(`end_turn`), se il topic ha un obiettivo `active` il sistema SHALL chiedere a un
giudice economico se l'obiettivo regge, e SHALL agire di conseguenza:

- `continue` → il server SHALL rimandare da solo un messaggio di continuazione
  allo stesso topic, per la STESSA via di una ripresa (`POST /api/chat`);
- `met` → il goal SHALL chiudersi `achieved` e i client SHALL riceverlo con
  `goal:updated`;
- `blocked_on_user` → il ciclo SHALL fermarsi lasciando l'obiettivo attivo: a
  farlo ripartire è il prossimo messaggio umano;
- risposta illeggibile → NON SHALL succedere niente, in silenzio.

Il ciclo SHALL avere questi freni, e ognuno SHALL essere verificabile da solo:
un tetto di continuazioni consecutive per goal; uno stop dopo due turni di fila
che non eseguono nessun tool; nessuna continuazione su un turno fermo su una
domanda all'utente o su un piano in attesa; nessuna continuazione sui turni
dispatchati dalla board, che hanno già il ciclo del dispatcher. Chiudere il goal
o fermare il ciclo dalla barra SHALL bastare a fermarlo.

I contatori del ciclo SHALL vivere sul goal nel database, non in memoria: un
tetto che si azzera al riavvio non è un tetto.

> **Perché.** Fino al 2026-09-03 `/goal` salvava l'obiettivo e lo re-iniettava a
> ogni turno, ma quando il turno finiva con l'obiettivo ancora aperto non
> succedeva niente: la chat si fermava, l'obiettivo restava sulla barra e nessuno
> lo perseguiva. Un lavoro lungo si interrompeva a metà senza prosieguo.

#### Scenario: Lavoro a metà, la chat prosegue da sola
- **GIVEN** un topic con un obiettivo attivo
- **WHEN** un turno finisce `end_turn` dicendo di aver fatto metà del lavoro
- **AND** il giudice risponde `continue`
- **THEN** parte un nuovo turno sullo stesso topic senza che nessuno scriva

#### Scenario: La continuazione non si spaccia per l'utente
- **GIVEN** una continuazione mandata dal server
- **THEN** la riga che apre il turno porta il marcatore della continuazione con
  il numero del tentativo
- **AND** in chat si vede come una riga di sistema compatta, non come una bolla
  dell'utente

#### Scenario: Obiettivo raggiunto
- **GIVEN** un topic con un obiettivo attivo
- **WHEN** un turno finisce e il giudice risponde `met`
- **THEN** il goal non è più attivo, il suo stato è `achieved`, e nessun turno
  nuovo parte

#### Scenario: C'è una domanda per l'utente
- **GIVEN** un topic con un obiettivo attivo
- **WHEN** il turno finisce con una domanda all'utente
- **THEN** nessun turno nuovo parte
- **AND** l'obiettivo resta attivo, in attesa

#### Scenario: Lavoro in background ancora vivo
- **GIVEN** un topic con un obiettivo attivo e un turno che finisce lasciando un Agent, un Bash o un Monitor in background
- **WHEN** il turno finisce `end_turn`, anche dopo aver usato tool
- **THEN** il giudice NON viene interrogato e nessun turno nuovo parte
- **AND** il turno che la CLI apre da sola quando quel lavoro riporta viene giudicato come ogni altro; se quel turno è vuoto e viene scartato, si giudica il turno rimasto in attesa
- **AND** se nessun turno finisce, il ciclo fa un check-in dopo 30, 60 e 120 minuti, come Claude Code, e poi aspetta il prossimo messaggio

#### Scenario: La chat aspetta una pull request
- **GIVEN** un topic con un obiettivo attivo e un'attesa `wait_for_pr` aperta e non scaduta
- **WHEN** un turno finisce `end_turn`
- **THEN** il giudice NON viene interrogato e nessun turno nuovo parte, come per il lavoro in background
- **AND** il turno che risponde all'esito dell'attesa viene giudicato come ogni altro

#### Scenario: Un'attesa dichiarata non riceve check-in
- **GIVEN** un topic con un obiettivo attivo e un'attesa `wait_for_pr` o `wait_for_local` aperta e non scaduta
- **WHEN** scade il tempo del check-in, anche contato da un lavoro precedente all'attesa
- **THEN** il giudice NON viene interrogato, nessun turno nuovo parte e nessun check-in è speso, finché l'attesa non scatta, scade o è annullata
- **AND** dopo, il ciclo riparte come prima: il risveglio dell'attesa apre il turno che si giudica, e senza risveglio si guarda entro un minuto

Il tetto dei giri di tool per turno è una fine della MACCHINA, non del modello:
il turno che lo raggiunge SHALL finire con la causa `tool-budget`, e NON SHALL
essere trattato come un guasto del provider. Con un obiettivo attivo il giudice
SHALL essere interrogato come dopo un `end_turn`; senza obiettivo il server
SHALL riprendere da solo UNA volta, con la riga di ripresa marcata, e se anche
la ripresa esaurisce i giri SHALL fermarsi e scriverlo in chat. Misurato il
05/09/2026: un topic con obiettivo attivo e passo in corso è rimasto muto sei
ore perché il tetto arrivava come `provider-error` e il ciclo lo saltava.

#### Scenario: Il tetto dei giri di tool non ferma l'obiettivo
- **GIVEN** un topic con un obiettivo attivo
- **WHEN** il turno finisce perché ha esaurito i giri di tool del server
- **THEN** il giudice viene interrogato come dopo un `end_turn`
- **AND** un guasto vero del provider continua a non essere un candidato

#### Scenario: Senza obiettivo, il tetto riprende una volta e poi si ferma
- **GIVEN** un topic senza obiettivo, non dispatchato e senza domande in sospeso
- **WHEN** il turno finisce per il tetto dei giri di tool
- **THEN** il server rimanda da solo UN messaggio di ripresa, marcato come ripresa
- **AND** se anche quel turno finisce per il tetto, nessun altro parte e in chat compare l'avviso che la ripresa automatica è sospesa

#### Scenario: Il tetto si ferma e lo scrive
- **GIVEN** un goal che ha già speso tutte le continuazioni consecutive previste
- **WHEN** un turno finisce e il giudice risponde `continue`
- **THEN** nessun turno nuovo parte
- **AND** in chat compare una riga che dice che l'auto-continuazione si è fermata

#### Scenario: Nessun progresso
- **GIVEN** un goal attivo con il ciclo in corso
- **WHEN** due turni di fila finiscono senza eseguire nessun tool
- **THEN** il ciclo si ferma e in chat lo si legge

### Requirement: CHAT-GOALLOOP-02 — La barra dell'obiettivo mostra il ciclo

La barra dell'obiettivo SHALL mostrare lo stato del ciclo di auto-continuazione:
il numero di continuazioni spese quando ne ha spesa almeno una, «in attesa di te»
quando il ciclo si è fermato su una domanda, e un comando per fermarlo. Fermare
il ciclo NON SHALL chiudere l'obiettivo: l'obiettivo resta nel contesto di ogni
turno, semplicemente nessuno compra più turni per perseguirlo.

#### Scenario: Il conteggio si vede
- **GIVEN** un obiettivo attivo con due continuazioni spese
- **THEN** la barra mostra il numero delle continuazioni

#### Scenario: Fermare il ciclo non chiude l'obiettivo
- **GIVEN** un obiettivo attivo con il ciclo in corso
- **WHEN** si preme Ferma sulla barra
- **THEN** l'obiettivo è ancora attivo
- **AND** alla fine del turno successivo nessuna continuazione parte

### Requirement: CHAT-USERROW-01 — Una riga `user` scritta dalla macchina non è una bolla della persona

Le righe `user` che il dispatcher scrive per far partire o continuare un turno
(kickoff, ripresa, sollecito, continuazione dopo un'interruzione) SHALL essere
marcate ALLA FONTE come righe della macchina, e una riga `user` scritta dalla
persona NON SHALL portare nessun marchio: un marchio su ogni riga non direbbe
niente.

Il client SHALL rendere una riga marcata come cartiglio di sistema (piegato,
con il nome di chi l'ha scritta), NON come bolla della persona a destra con il
bottone di modifica: trecento righe di istruzioni della board in bocca alla
persona sono una bugia a schermo.

#### Scenario: la busta del dispatcher
- **GIVEN** un turno avviato dalla board con la sua busta
- **THEN** la riga `user` SHALL portare il marchio della macchina e SHALL comparire come cartiglio, non come bolla

#### Scenario: il messaggio della persona
- **GIVEN** una riga `user` scritta dalla persona nel composer
- **THEN** NON SHALL portare nessun marchio e SHALL restare una bolla

### Requirement: CHAT-PERSIST-01 — La riga di un turno non si riscrive per intero a ogni evento

Un turno in corso SHALL riscrivere la propria colonna `blocks` a intervalli
(ogni N eventi e a fine turno), non a ogni delta o evento di tool: il costo di
un turno in byte scritti SHALL crescere in modo lineare con i suoi eventi, non
quadratico.

Con `blocks` sulla riga, la colonna `tool_calls` NON SHALL essere scritta una
seconda volta: le chiamate di tool si leggono dalla timeline. Chi scrive la
timeline lo dichiara (`mirroredInBlocks`), invece di farlo indovinare alla riga.

#### Scenario: quindici eventi, poche scritture
- **GIVEN** un turno che riceve quindici eventi di tool
- **THEN** la colonna `blocks` SHALL essere riscritta un numero di volte limitato dall'intervallo, e per intero solo a fine turno

#### Scenario: nessuna seconda copia
- **GIVEN** una riga che porta `blocks`
- **THEN** `tool_calls` SHALL restare vuota e i tool SHALL essere letti dalla timeline

### Requirement: CHAT-PERSIST-02 — Un database occupato non spegne il server

Una scrittura SQLite raggiunta da un timer, da un intervallo o da una promise
che nessuno aspetta NON SHALL far uscire il processo quando il database la
rifiuta come occupato (`SQLITE_BUSY` o `SQLITE_LOCKED` oltre `busy_timeout`).
La scrittura SHALL essere riprovata più tardi, oppure il giro SHALL essere
saltato con un avviso quando un giro successivo la rifà. Ogni altro errore
SHALL comportarsi come prima.

#### Scenario: un timer incontra il lock
- **GIVEN** un'altra connessione che tiene il lock di scrittura
- **WHEN** un timer scrive e il database la rifiuta come occupato
- **THEN** il processo SHALL restare su e la scrittura SHALL arrivare quando il lock viene lasciato

#### Scenario: una promise senza await incontra il lock
- **GIVEN** una promise lanciata senza await che scrive
- **WHEN** il database la rifiuta come occupato
- **THEN** il rifiuto SHALL diventare un avviso, non un rifiuto non gestito

### Requirement: CHAT-PERSIST-03 — Il testo finale dopo i tool arriva sulla riga

Il testo che il modello scrive dopo una o più chiamate di tool SHALL arrivare
nel `content` della riga e in un blocco `text` della sua timeline, e la lettura
della chat (`GET /api/history/:sessionKey`) SHALL restituirlo. Il runtime
nativo SHALL consegnare all'handler ogni carattere di ogni blocco di testo del
giro, anche quello che non arriva come `text_delta` (un `content_block_start`
che lo porta già). La route SHALL leggere il testo finale anche da
`ProviderDoneMessage.result` e aggiungere a contenuto e timeline solo la parte
che manca, quando dove va è certo; altrimenti non aggiunge niente. Il 18/12
(card b0fb391e) tre risposte di una chat erano righe di soli ragionamento e
tool, con `content` vuoto, dopo un testo che il modello aveva scritto.

#### Scenario: un giro di tool, poi il testo
- **GIVEN** un turno nativo che chiama un tool e poi scrive il testo finale
- **THEN** la riga chiusa ha quel testo nel `content`, l'ultimo blocco è `text` con quel testo, e la history lo restituisce

#### Scenario: due giri di tool, poi il testo
- **GIVEN** un turno nativo con due giri di tool e poi il testo finale
- **THEN** la riga chiusa e la history portano quel testo, una volta sola

#### Scenario: il testo finale arriva solo nella fine del turno
- **GIVEN** un turno nativo il cui testo finale non è passato dallo stream ma è nel `result` di `onDone`
- **THEN** la riga e la history portano quel testo, una volta sola

#### Scenario: la riga è già chiusa da fuori quando il turno finisce
- **GIVEN** una riga chiusa da fuori (spazzino, watchdog, fine di un riattacco) mentre il turno nativo era vivo, e un `onDone` il cui `result` ha il testo finale che la riga non ha
- **THEN** quel testo è aggiunto a `content` e alla timeline della riga del turno; un `onDone` il cui testo la riga ha già non scrive niente, e il `result` di un provider diverso dal nativo non è mai preso

#### Scenario: il turno finisce senza nessun server che lo segue
- **GIVEN** la riga di un turno nativo chiusa da fuori (`closed-outside` o `cut-by-restart`) mentre il suo processo continuava, che poi chiama altri tool e scrive il testo finale senza che nessun server lo segua, e il messaggio dopo che adotta quel turno
- **THEN** il testo finale della sua conversazione è aggiunto a `content` e alla timeline di quella riga, una volta sola, e la history lo restituisce; una riga `done` o `stopped`, o un turno più vecchio della riga, non sono toccati

### Requirement: CHAT-INT-01 — Un turno interrotto dice perché, e offre una via d'uscita

Quando il sistema chiude un turno che non è arrivato in fondo, il messaggio SHALL
portare la CAUSA in forma strutturata (il blocco `error` con `cause`, lo stesso
vocabolario di `stream:end`, e l'istante `at`), non solo un testo appeso in
fondo alla prosa. Il client SHALL mostrare sopra il composer un banner
«Risposta interrotta», con la causa scritta nella lingua dell'interfaccia e un
comando che rimanda l'ultimo messaggio dell'utente. Il marcatore testuale in
`content` SHALL restare, come fallback per i client che non sanno leggere la
causa.

Il banner NON SHALL comparire quando il turno lo ha fermato la persona (`cause`
`user`: quel caso ha già il suo banner), quando il turno sta ancora rispondendo,
e su una riga senza `cause` (scritta prima che questo campo esistesse: assente
vuol dire «non attribuito», non «watchdog»).

#### Scenario: Il watchdog chiude un turno e il banner lo dice
- **GIVEN** un turno in corso che ha già scritto della prosa
- **WHEN** il watchdog lo chiude perché il processo del fornitore è morto
- **THEN** il messaggio porta un blocco `error` con `cause: "watchdog"` e l'istante
- **AND** sopra il composer compare il banner «Risposta interrotta» con la causa in chiaro

#### Scenario: Il turno si interrompe mentre lo si sta guardando
- **GIVEN** una chat aperta con un turno che sta rispondendo
- **WHEN** arriva la fine del turno con la causa (`stopCause`) e nessuno ricarica la pagina
- **THEN** il banner compare da sé, con la causa in chiaro
- **AND** la prosa già scritta resta al suo posto

#### Scenario: Il modello rifiuta la richiesta
- **GIVEN** un turno che il modello chiude con un rifiuto e senza una parola
- **THEN** il messaggio dice che la richiesta è stata rifiutata, e perché
- **AND** la fine registrata resta un rifiuto, non una risposta vuota: una card non rimanda le stesse parole, la passa alla persona

#### Scenario: Una fine pulita non accende nessun banner
- **GIVEN** una chat aperta con un turno che sta rispondendo
- **WHEN** il turno finisce normalmente, senza causa di interruzione
- **THEN** nessun banner compare

#### Scenario: Il reaper d'inattività chiude un turno tagliato a metà risposta
- **GIVEN** un turno che ha già scritto una risposta lunga
- **WHEN** il reaper d'inattività lo chiude perché il processo figlio è morto
- **THEN** la prosa già scritta resta al suo posto
- **AND** in fondo alla sua timeline compare il verdetto con `cause: "watchdog"` e l'istante
- **AND** una seconda passata del reaper non aggiunge un secondo verdetto

#### Scenario: Una riga senza timeline non si riscrive
- **GIVEN** un turno chiuso dal reaper la cui timeline è vuota
- **THEN** il verdetto NON viene scritto nei blocchi
- **AND** la spiegazione resta quella che il reaper mette in `content`, che è ciò che quella riga disegna

#### Scenario: Riprova rimanda l'ultimo messaggio dell'utente
- **GIVEN** il banner di turno interrotto a schermo
- **WHEN** si preme «Riprova»
- **THEN** l'ultimo messaggio dell'utente riparte come turno nuovo

#### Scenario: Il banner sparisce quando la risposta arriva
- **GIVEN** il banner di turno interrotto a schermo
- **WHEN** un turno nuovo risponde sulla stessa chat
- **THEN** il banner non c'è più

#### Scenario: Uno stop della persona non accende il banner
- **GIVEN** un turno chiuso con causa `user`
- **THEN** il banner «Risposta interrotta» non compare

### Requirement: CHAT-INT-02 — Una ripresa automatica si vede mentre accade

Quando il server riprende da solo un turno che il suo riavvio aveva tagliato
(rimandando l'ultimo messaggio dell'utente), il turno SHALL dichiararlo sul filo
(`resumedBy: "server"` su `stream:start`) e il banner SHALL dire che la ripresa
è in corso, con lo stesso indicatore di attività di una risposta in streaming.

Il comando «Riprova» NON SHALL essere disponibile mentre la ripresa è in corso:
rimanderebbe lo stesso messaggio che il server sta già rimandando, cioè un
secondo turno su una chat che ne ha uno aperto. Il banner SHALL chiudersi da sé
al primo token, e SHALL tornare allo stato «Risposta interrotta» con la causa e
il comando di rimando se la ripresa finisce a sua volta con una causa.

Il banner SHALL stare in fondo al thread, sotto l'ultimo messaggio e sopra il
composer, dove l'occhio sta durante una risposta.

#### Scenario: Il server riprende e il banner lo dice
- **GIVEN** un turno tagliato con causa `server-shutdown` e il banner a schermo
- **WHEN** il server riprende da solo sulla stessa chat
- **THEN** il banner dice che la ripresa è in corso, con l'indicatore di attività
- **AND** il comando «Riprova» non è più a schermo

#### Scenario: Il primo token chiude il banner
- **GIVEN** il banner di ripresa in corso a schermo
- **WHEN** arriva il primo token della risposta ripresa
- **THEN** il banner non c'è più

#### Scenario: Una ripresa che fallisce riporta la via d'uscita
- **GIVEN** il banner di ripresa in corso a schermo
- **WHEN** anche il turno ripreso finisce con una causa di interruzione
- **THEN** il banner torna «Risposta interrotta» con quella causa
- **AND** il comando «Riprova» è di nuovo a schermo

### Requirement: USERROW-01 — A `user` row nobody typed says so, and one somebody typed does not

Two turns reach the chat wearing the person's role without being the person:
the dispatcher's envelope (kickoff, resume, nudge of a board task) and the goal
loop continuation. Both HAVE to be `user` rows, because that is the only role a
provider answers. Measured on the live database: 411 rows opening with the
kickoff text and 1,033 with the interrupted-turn text, all with a NULL author.

A row written by the dispatcher SHALL carry a `dispatched-envelope` mark, and a
row bought by the goal loop SHALL carry a `goal-nudge` mark with its attempt
number. A row the person really typed SHALL carry NOTHING: absent marks are
what gives the present ones any meaning.

The absence SHALL be `undefined`, never an empty list: an empty `blocks` column
would claim "we looked and found nothing" where the truth is there was nothing
to mark, and it is also what every row written before this rule carries.

A continuation number that is not a positive number NOT SHALL produce a mark:
zero is the loop saying it bought nothing, and a non-numeric value is not a
continuation to invent one from.

#### Scenario: the person's own message
- **GIVEN** a `user` row with no dispatch and no continuation
- **THEN** no marks SHALL be written, and the column SHALL stay unset

#### Scenario: the board's envelope
- **GIVEN** a turn the board drives
- **THEN** the row SHALL carry the `dispatched-envelope` mark

#### Scenario: a continuation the loop bought
- **GIVEN** a turn bought by the goal loop as attempt 3
- **THEN** the row SHALL carry the continuation mark with attempt 3

### Requirement: DISPENV-01 — The dispatcher's envelope is drawn as a service line, not as your bubble

A row marked as the dispatcher's envelope NOT SHALL be drawn as a right-hand
user bubble: three hundred lines of generated instructions in the person's
mouth, with an "edit" button on hover, is the transcript lying about who spoke.

The renderer SHALL read the mark off the row's blocks and draw ONE collapsed
service line instead. COLLAPSED, NOT HIDDEN: the resume envelope quotes the
person's own message inside it, so the text SHALL stay one click away.

The mark SHALL be recognised beside other marks on the same row, and an
unmarked row SHALL keep the ordinary bubble.

#### Scenario: a kickoff row
- **GIVEN** a `user` row carrying the `dispatched-envelope` mark
- **THEN** the service line SHALL be rendered and the user bubble NOT SHALL be

#### Scenario: a row a person typed
- **GIVEN** a `user` row with no marks
- **THEN** the ordinary bubble SHALL be rendered

### Requirement: CHAT-ENV-01 — La busta dispatchata porta i commenti che consegna, e le buste già scritte si marcano

Una riga `user` scritta dal dispatcher (kickoff, ripresa, sollecito, continuazione
dopo un'interruzione) SHALL portare il blocco `{ kind: 'dispatched-envelope' }`, e
una busta di ripresa SHALL poter portare `commentIds: string[]`, gli id dei
commenti umani che consegna. Il blocco SHALL essere scritto ALLA FONTE da chi
avvia il turno (`dispatchedFor` nel body di `/api/chat`), e NON SHALL essere
dedotto dal testo da nessun lettore: il client SHALL riconoscere una busta SOLO dal
blocco.

Le buste già scritte prima del marchio SHALL essere marcate da una migration che
riconosce le quattro aperture del dispatcher ANCORATE all'inizio della riga, su
righe `role='user'` con `blocks IS NULL`; una riga già marcata SHALL restare
com'è, e una riga di una persona che cita la busta a metà frase SHALL restare
`NULL`. La migration SHALL essere provata ESEGUENDO il file su un DB sintetico, e
il DB vivo SHALL essere salvato PRIMA che il file esista.

Una busta marcata SHALL essere disegnata dalla chat del topic come riga collassata
(`DispatchEnvelopeRow`), la stessa che usa la conversazione della card.

MISURA: `sqlite3 -readonly data/topics.db "select count(*) from messages where
role='user' and blocks is null and (content like 'You are the exclusive owner of
task%' or content like 'Human update on task%' or content like 'Your previous turn
on this task was interrupted%' or content like 'LAST TURN on%')"` → 0 (riferimento
prima della migration: 2301). `bun test tests/integration/migration-*-dispatched-envelopes.test.ts`
verde: quattro aperture marcate, la riga umana a metà frase `NULL`, la riga già
marcata invariata. `bun test server/lib/user-row-marks.test.ts` verde:
`commentIds` scritti solo con `dispatched` e con elenco non vuoto.

#### Scenario: la ripresa porta gli id
- **GIVEN** un turno avviato con `dispatched: true` e `dispatchedFor: ['c1']`
- **THEN** la riga `user` salvata ha `blocks = [{kind:'dispatched-envelope', commentIds:['c1']}]`

#### Scenario: il kickoff non porta id
- **GIVEN** un turno avviato con `dispatched: true` senza `dispatchedFor`
- **THEN** la riga ha `blocks = [{kind:'dispatched-envelope'}]`

#### Scenario: le buste vecchie si marcano, la citazione no
- **GIVEN** un DB sintetico con quattro righe `user` che aprono con le quattro buste,
  una riga `user` «come diceva: Human update on task…» e una riga già marcata
- **WHEN** il file di migration viene eseguito
- **THEN** le quattro righe hanno il blocco `dispatched-envelope`
- **AND** la riga che cita resta con `blocks IS NULL`
- **AND** la riga già marcata è identica a prima

#### Scenario: la chat non attribuisce la busta alla persona
- **GIVEN** una riga `user` marcata `dispatched-envelope`
- **THEN** la chat del topic la disegna come riga collassata, non come bolla della persona

### Requirement: CHAT-FAIL-01 — Un'azione della chat che fallisce lo DICE

Quattro azioni del pannello di chat scrivono sul server senza aggiornamento
ottimistico: «Remember this» sulla bolla, la barra dell'obiettivo (chiusura e
rinomina), le pastiglie del contesto (esclusione e rimozione file) e l'incolla di
immagini nel composer. Per ognuna, un rifiuto del server SHALL produrre un toast
di errore che riporta il messaggio del server, e NON SHALL essere buttato in un
`catch {}` vuoto o in un `console.warn`.

Sulla RINOMINA dell'obiettivo il campo di modifica SHALL restare aperto col testo
digitato finché la scrittura non riesce: chiuderlo prima della risposta rimette a
schermo il testo vecchio, che è indistinguibile da un successo. Un secondo invio
mentre la prima scrittura è in volo NON SHALL partire.

L'incolla di più immagini SHALL usare `Promise.allSettled`: le immagini leggibili
entrano nel composer e il toast SHALL nominare il file scartato. Una sola immagine
illeggibile NON SHALL far cadere l'intero incollaggio.

FUORI: nessun aggiornamento ottimistico nuovo. La barra continua a mostrare quello
che il server ha davvero.

MISURA: `npx playwright test tests/e2e/chat-silent-failures.spec.ts` verde, quattro
scenari, ciascuno con la sua rotta mockata a 500 o abortita.

#### Scenario: «Remember this» rifiutato lo dice
- **GIVEN** una bolla dell'assistente con il bottone «Remember this»
- **AND** `POST /api/memory/*/append` risponde 500
- **WHEN** la persona clicca il bottone
- **THEN** compare un toast di errore con il messaggio del server

#### Scenario: la rinomina dell'obiettivo che fallisce tiene il campo aperto
- **GIVEN** una barra dell'obiettivo con un obiettivo attivo
- **AND** la scrittura del goal risponde 500
- **WHEN** la persona apre la matita, scrive un testo nuovo e conferma
- **THEN** compare un toast di errore
- **AND** il campo di modifica resta aperto col testo digitato, non col vecchio

#### Scenario: la pastiglia di contesto che non si spegne lo dice
- **GIVEN** il popover del contesto con un file elencato
- **AND** `PATCH /api/topics/*` risponde 500
- **WHEN** la persona spegne la pastiglia
- **THEN** compare un toast di errore
- **AND** la pastiglia resta accesa, perché il file è ancora nel contesto

#### Scenario: un'immagine illeggibile non porta via le altre
- **GIVEN** il composer a fuoco
- **WHEN** la persona incolla insieme un'immagine valida e una corrotta
- **THEN** l'anteprima della valida entra nel composer
- **AND** un toast di errore nomina il file scartato

### Requirement: CHAT-HIST-01 — La chat si apre sulla CODA, e il resto arriva da solo

All'apertura di una chat — ricarico, cambio scheda, rientro — il client SHALL
chiedere al server SOLO gli ultimi `HISTORY_FIRST_PAGE` messaggi
(`shared/history-paging.ts`), e il sipario SHALL alzarsi quando QUELLA pagina è
dipinta, intera e ferma. Prima aspettava la storia completa, che su una chat
vera pesa da 200 KB a 2,6 MB e arriva in 0,7-1,7 s, cioè fino al tetto del
sipario (1200 ms). Una chat con meno di una pagina di messaggi SHALL fare UNA
richiesta sola, come prima; la coda NON SHALL essere chiesta due volte.

La copia locale (`messages-cache-*`) SHALL contenere la STESSA coda della prima
pagina, per numero di messaggi, con il tetto in byte come sola guardia: così il
primo fotogramma disegnato dalla cache È la prima pagina, e la risposta del
server la conferma senza aggiungere né togliere righe.

I messaggi precedenti (`limit: 0` con il cursore `before` = id del più vecchio
della pagina, WIRE-11) SHALL arrivare da soli: fusi nello store quando la pane
non è a schermo (scheda dietro un'altra, viewport alta zero), oppure mentre chi
legge risale verso di loro. Con un gesto vero (rotella, dito, i tasti che salgono
come PagSu e Shift+Spazio, una pressione tenuta come la barra trascinata, e lo
scorrere che continua dopo, come l'inerzia di un colpo di dito) a meno di
`OLDER_STAGE_SCREENS` schermate dalla cima della finestra caricata il client
SHALL chiederli e tenerli da parte; a meno di `OLDER_MERGE_SCREENS` schermate
SHALL fonderli (`shared/history-paging.ts`), ma solo a lista FERMA: nessuno
scroll da 150 ms, nessuna pressione tenuta, righe arrivate, scheda a schermo
(`mergeAtRest`). Chi sale ne esprime il desiderio, non l'ora: PagSu,
Shift+Spazio e Home scorrono animati per una dozzina di fotogrammi, e una
fusione caduta a metà dell'animazione faceva saltare le righe lette di
migliaia di px. Chi resta sulla coda senza scorrere NON SHALL far partire
nessuna richiesta.

La fusione SHALL lasciare ferme le righe sotto gli occhi di chi legge. Una lista
virtuale indirizza le righe per indice, e anteporre ottanta messaggi cambia ciò
che «la riga 30» mostra: il rimedio è `firstItemIndex` di Virtuoso, dalla 4.18.13
in poi, che compensa lo scorrimento nello stesso fotogramma (con la 4.18.1 costava
un fotogramma vuoto e un CLS di 0,60). Il contratto, misurato fotogramma per
fotogramma sul TESTO dei messaggi in vista, sia nel fotogramma d'animazione sia
dopo il layout e i ResizeObserver dell'app, prima del paint: dal fotogramma
prima della fusione ai venti dopo il testo letto non si sposta più di 1 px;
nessun fotogramma resta senza righe; CLS al più 0,01 dove il motore lo misura
(PERF-01), contando gli spostamenti che si vedono a schermo. Ciò che la fusione
toglie dalla prima riga caricata (la riga «Carica i messaggi precedenti», il
separatore di data del primo messaggio) sta sopra il testo letto, e la riga si
tiene per il suo bordo inferiore; le righe anteposte che cadono subito sopra
chi legge sono misurate nel fotogramma in cui compaiono. Il resto lo chiede lo scroll di chi sale; la rotella lo
chiede da sé solo in cima, dove la lista non si muove più e nessuno scroll arriva. Al ritorno della
pane la viewport SHALL trovarsi dove era: in fondo se lì riposava, sulla riga che
aveva in cima se la persona aveva scorso, anche quando la richiesta era partita
risalendo e la risposta arriva a scheda nascosta. Nessuno scheletro nuovo.

Il «↓ N» (il pulsante per tornare in fondo) SHALL contare solo i messaggi
cresciuti in FONDO alla lista: il resto della storia fuso sopra chi legge è
vecchio, NON SHALL far crescere il numero né far comparire il banner dei
messaggi nuovi.

Finché il resto non è arrivato la chat è PARZIALE, e in cima alla finestra
caricata SHALL comparire una riga discreta «Carica i messaggi precedenti (n)» —
stessa geometria dei divisori di compattazione, icona lucide, italiano e inglese.
Chi ci arriva prima della rete la SHALL trovare in attesa (`aria-busy`, l'icona
che gira) se il resto è già in viaggio; altrimenti (una richiesta fallita) il
click lo chiede e riàncora la lista sul messaggio che era il primo: un salto
chiesto non è uno spostamento. Le superfici che leggono «tutti i
messaggi» SHALL saperlo (`historyCompleteness`): un divisore di compattazione la
cui ancora non è ancora caricata NON SHALL essere disegnato in cima; un salto
dalla palette a un messaggio non ancora presente SHALL chiedere il resto invece
di rinunciare al bersaglio. I percorsi che ricevono il thread intero (cambio
ramo, cancellazione, ricarico dopo una modifica) SHALL marcare la chat completa.

#### Scenario: il sipario si alza sulla coda, e la pagina vecchia non viene nemmeno chiesta finché la pane è a schermo
- **GIVEN** una chat con tre pagine di messaggi già vista da questo dispositivo
- **AND** la risposta ai messaggi precedenti alla prima pagina trattenuta per due secondi
- **WHEN** la persona ricarica e resta a guardare la chat
- **THEN** la conversazione è visibile con i suoi ultimi messaggi entro il tetto del sipario
- **AND** la coda è stata chiesta una volta sola e i messaggi precedenti zero volte
- **AND** il CLS del ritorno resta al più 0,01

#### Scenario: la storia si completa mentre la scheda è dietro un'altra
- **GIVEN** la chat parziale del primo scenario
- **WHEN** la persona passa a un'altra scheda e poi torna
- **THEN** i messaggi precedenti sono stati chiesti (una volta) mentre la scheda era nascosta
- **AND** al ritorno la chat è di nuovo in fondo, sull'ultimo messaggio
- **AND** il primo messaggio della chat è raggiungibile scorrendo in alto, senza la riga «Carica i messaggi precedenti»

#### Scenario: salendo, i messaggi precedenti arrivano da soli e le righe lette restano ferme
- **GIVEN** una chat di tre pagine aperta sulla coda
- **WHEN** la persona risale con la rotella fino a oltre la soglia della fusione, fermandosi dopo ogni colpo
- **THEN** i messaggi precedenti sono chiesti una volta sola, senza click
- **AND** la fusione cade a lista ferma, e le righe a schermo si spostano di 0 px (± 1 px) nei fotogrammi dopo
- **AND** nessun fotogramma resta senza righe, e il CLS resta al più 0,01
- **AND** scorrendo ancora il primo messaggio della chat è visibile, e la riga «Carica i messaggi precedenti» non c'è più

#### Scenario: con PagSu, Shift+Spazio e Home la fusione aspetta la lista ferma
- **GIVEN** una chat di tre pagine aperta sulla coda
- **WHEN** la persona risale con PagSu, con Shift+Spazio o con Home, anche con la risposta ai messaggi precedenti in ritardo di 1500 ms, e Home la porta in cima alla finestra caricata
- **THEN** dal fotogramma prima della fusione ai venti dopo il testo dei messaggi letti non si sposta più di 1 px, campionato in rAF e dopo i ResizeObserver
- **AND** intorno alla fusione nessun fotogramma resta senza righe, e la richiesta è una sola

#### Scenario: la scheda lasciata col resto in volo
- **GIVEN** due chat nella stessa finestra, una lunga aperta sulla coda
- **WHEN** la persona risale nella fascia della fusione con la risposta trattenuta, passa all'altra scheda, la risposta arriva, torna
- **THEN** in cima c'è lo stesso messaggio, con l'offset entro 2 px

#### Scenario: il «↓» non conta i messaggi vecchi
- **GIVEN** una chat di tre pagine aperta sulla coda
- **WHEN** la persona risale con la rotella finché il resto è fuso
- **THEN** il «↓» non porta un numero e il banner «New messages» non c'è

#### Scenario: chi arriva in cima prima della rete trova la riga in attesa, e il resto entra da solo
- **GIVEN** la chat parziale appena ricaricata, con la risposta ai messaggi precedenti trattenuta
- **WHEN** la persona scorre subito in cima alla finestra caricata
- **THEN** i messaggi precedenti sono stati chiesti una volta, dallo scorrimento
- **AND** in cima c'è la riga «Carica i messaggi precedenti (n)» in attesa, con n = messaggi mancanti
- **WHEN** la risposta arriva
- **THEN** il resto entra senza click, la riga sparisce, e la riga che si stava leggendo resta dov'era, al più spostata dell'altezza della riga sparita
- **AND** scorrendo ancora in alto il primo messaggio della chat è visibile

#### Scenario: con la tastiera o trascinando la barra il resto arriva lo stesso
- **GIVEN** una chat di tre pagine aperta sulla coda
- **WHEN** la persona risale premendo Shift+Spazio un passo per volta, oppure tiene premuta la lista mentre la porta su, come trascinando la barra
- **THEN** il resto arriva da solo, con una richiesta sola

#### Scenario: scrivere nel composer o scorrere in giù non carica la storia
- **GIVEN** una chat parziale di righe corte, aperta sulla coda, con la coda già dentro la fascia in cui salire carica
- **WHEN** la persona scrive nel composer muovendo il cursore con le frecce, lo allunga di quattro righe e poi lo svuota
- **AND** più in alto nella lista gira la rotella in giù
- **THEN** i messaggi precedenti non sono stati chiesti e la chat resta parziale
- **WHEN** la persona gira la rotella in su
- **THEN** il resto arriva da solo, con una richiesta sola

#### Scenario: una chat più corta di una pagina
- **GIVEN** una chat con meno di `HISTORY_FIRST_PAGE` messaggi
- **WHEN** la persona ricarica
- **THEN** il client fa UNA sola richiesta di storia, nessuna con `before`

### Requirement: CHAT-WAIT-03 — ⌘J porta alla prossima chat che ti aspetta

Un comando SHALL portare il fuoco sulla prossima riga della sidebar in attesa di
una tua risposta, nel senso di CHAT-WAIT-01: ferma su una domanda o un
permesso, oppure su un piano da approvare quando a chiederlo è Claude Code con
gli hook (`cli` e terminali Claude Code). Da tastiera è `Mod+J` (⌘J sul Mac,
Ctrl+J altrove).

**Le mete.** Una meta SHALL essere una riga chat il cui topic sta in
`awaitingInputTopics`, oppure una riga terminale Claude Code il cui id sta in
`claudePhaseAwaitingInputTermIds`: le righe che la sidebar colora d'ambra. Una
chat al lavoro, una chat col turno finito (`awaiting-user`, `paused`) e un
sotto-agente annidato NON SHALL essere mete. Nemmeno la chat del runtime
nativo col piano che l'app chiede a fine turno (`server/lib/plan-approval.ts`):
il turno è chiuso, la riga non è ambra, e questa change non la colora. Il
«visto» non conta: una meta guardata resta una meta finché la domanda è aperta.

**L'ordine.** Le mete SHALL essere ordinate da una funzione pura
`waitingQueue(allItems, pinnedIds, sig)` in `client/src/lib/waitingQueue.ts`:
prima le righe fissate, nell'ordine dei Fissati (un progetto fissato porta al
suo posto le mete fra le sue tab, che la sua fascia disegna lì e la lista sotto
non ripete); poi quelle che `groupSidebarItemsByState` mette in «Attende te», nel
loro ordine. Ogni soggetto
SHALL comparire una volta sola, alla prima occorrenza: una chat fissata dentro un
progetto sta sia fra i Fissati sia fra i figli che la vista promuove, e conta
fra i Fissati.

**Il passo.** La meta SHALL essere scelta da una funzione pura
`nextWaiting(queue, focused, last)`:

- se la riga a fuoco è una meta, la prima meta dopo di lei; dopo l'ultima, la
  prima;
- se la riga a fuoco è quella dove l'ultimo passo ti ha portato e non è più una
  meta, la prima meta che la seguiva nella coda di quel passo; se non ne resta
  nessuna, la prima;
- altrimenti la prima meta.

Nessuna meta diversa dalla riga a fuoco SHALL dare un avviso («Nessuna chat ti
aspetta» a coda vuota, «Nessun'altra chat ti aspetta» se l'unica è quella a
fuoco) e nessun cambio di fuoco.

**Il gesto.** Il tasto SHALL annunciare l'evento `topics:next-waiting` e basta;
la sidebar (`TopicTree`) SHALL rispondere chiamando lo stesso gestore del clic
sulla riga: `handleChatRowClick` per le chat, e per i terminali un
`handleTerminalRowClick` che spegne il «finito» (`clearTerminalFinished`) e poi
chiama `onTerminalClick`, estratto dalla riga (`TopicTree.tsx:2376`) e usato da
lei e dal tasto. Una meta disegnata nella card di un gruppo che la finestra non
mostra SHALL passare prima da `goToSpace` di quel gruppo, come fa la cattura del
clic sulla card (`SpaceGroups`): la finestra va sul gruppo, e in una
finestra-gruppo (`?space=`) la query lo segue; un gruppo che vive in una
finestra sua viene portato davanti. Una meta FISSATA non sta in nessuna card
(i fissati stanno nel blocco delle tessere sopra i gruppi): il suo gruppo SHALL
leggersi dalla mappa delle pane (`sidebarItemSpace`), e la meta SHALL fare la
stessa deviazione; anche il clic sulla sua tessera la fa, e così SHALL fare la
tessera di OGNI tipo (chat, terminale, progetto, browser, utility), dalla stessa
`goToHomeSpaceOf`. Fa eccezione la sola board, che porta la finestra dal suo
gruppo con `onOpenBoard`. In una finestra normale (senza `?space=`) il passo
SHALL commutare la griglia sul gruppo della meta, e la query NON SHALL comparire.

**Il tasto.**

- Il registro `shared/shortcuts.ts` SHALL avere la voce `[MOD, 'J']` nel gruppo
  «Chat» con `native: { chars: ['j'] }`, e `shortcuts_generated.rs` SHALL essere
  rigenerato: con una pane browser a fuoco l'accordo SHALL arrivare lo stesso.
- Il gestore SHALL confrontare `e.key`, non `e.code`, e SHALL scattare anche con
  il fuoco nel composer o in un altro campo di testo.
- Sul ramo `ctrlKey` il gestore SHALL cedere a terminale ed editor
  (`isRawKeySurfaceFocused`), dove Ctrl+J è un tasto vero.
- Con Shift o Alt premuti il gestore NON SHALL scattare.

#### Scenario: due chat in attesa e una al lavoro
- **GIVEN** su `:13334`, vista per stato, tre chat: A ferma su un permesso (`session:state` con fase `awaiting-approval`), B ferma su una domanda dentro l'app (stream aperto e ultima riga con `mcp__topics__ask_user_question` in `waiting_for_input`), C con uno stream aperto e nessuna domanda
- **AND** il fuoco su C
- **WHEN** si preme ⌘J tre volte
- **THEN** la tab a fuoco (`[role="tab"][data-active="true"]`) è, nell'ordine, la prima riga di `sidebar-state-section-awaiting`, poi la seconda, poi di nuovo la prima
- **AND** C non riceve mai il fuoco

#### Scenario: la successiva dopo quella a fuoco
- **GIVEN** `queue = [A, B, C]` e il fuoco su B
- **WHEN** si chiede `nextWaiting`
- **THEN** la risposta è C

#### Scenario: dopo l'ultima si riparte
- **GIVEN** `queue = [A, B, C]` e il fuoco su C
- **THEN** la risposta è A

#### Scenario: il fuoco fuori dalla coda
- **GIVEN** `queue = [A, B]`, il fuoco su una chat al lavoro e nessun passo precedente
- **THEN** la risposta è A

#### Scenario: dopo una risposta si va avanti, non indietro
- **GIVEN** l'ultimo passo ha portato su B con `queue = [A, B, C]`
- **AND** hai risposto a B, quindi ora `queue = [A, C]` e il fuoco è ancora su B
- **THEN** la risposta è C

#### Scenario: nessun'altra meta
- **GIVEN** `queue = [A]` e il fuoco su A, oppure `queue = []`
- **THEN** la risposta è `null`

#### Scenario: in app, nessun'altra chat ti aspetta
- **GIVEN** su `:13334` una sola chat A ferma su un permesso (`session:state` con fase `awaiting-approval`), a fuoco
- **WHEN** si preme ⌘J
- **THEN** compare il `toast` «Nessun'altra chat ti aspetta»
- **AND** la tab a fuoco è ancora A

#### Scenario: l'ordine è quello della sidebar
- **GIVEN** una chat fissata F in attesa, una chat P in attesa dentro un progetto, e una chat L in attesa fuori dai progetti che nella lista sta sopra al progetto
- **WHEN** si calcola `waitingQueue`
- **THEN** la coda è `[F, L, P]`

#### Scenario: una chat fissata dentro un progetto conta una volta
- **GIVEN** una chat X fissata e in attesa dentro un progetto, e una chat A in attesa fuori dai progetti
- **WHEN** si calcola `waitingQueue`
- **THEN** la coda è `[X, A]`, e la sua lunghezza, che è il numero della porta di CHAT-WAIT-04, è 2

#### Scenario: una chat in attesa dentro un progetto fissato
- **GIVEN** un progetto fissato con dentro una chat Q in attesa, e una chat A in attesa fuori dai progetti
- **WHEN** si calcola `waitingQueue`
- **THEN** la coda è `[Q, A]`

#### Scenario: un turno finito non è una meta
- **GIVEN** una chat in `awaitingFeedbackTopics` per la fase `awaiting-user` e non in `awaitingInputTopics`
- **THEN** non è nella coda

#### Scenario: un terminale fermo su un permesso è una meta
- **GIVEN** un terminale Claude Code in `claudePhaseAwaitingInputTermIds`
- **THEN** è nella coda, al posto della sua riga

#### Scenario: su Windows Ctrl+J resta al terminale
- **GIVEN** su `:13334` una chat A ferma su un permesso e il fuoco dentro un terminale
- **WHEN** si scrive `echo $((6*7))<marcatore>` e si preme Ctrl+J (`ctrlKey` sì, `metaKey` no)
- **THEN** il terminale stampa `42<marcatore>`: il tasto è arrivato alla shell come a capo
- **AND** A non riceve il fuoco
- **WHEN** si preme ⌘J nello stesso terminale
- **THEN** a fuoco va A

#### Scenario: su Windows Ctrl+J resta all'editor
- **GIVEN** su `:13334` una chat A ferma su un permesso e il fuoco dentro un editor CodeMirror (`.cm-editor`) di un progetto
- **WHEN** si preme Ctrl+J e poi si scrive un marcatore
- **THEN** il marcatore compare nell'editor e A non riceve il fuoco
- **WHEN** si preme ⌘J nello stesso editor
- **THEN** a fuoco va A

#### Scenario: Ctrl+J scatta anche dal composer
- **GIVEN** su `:13334` una chat A ferma su un permesso e il fuoco nel composer di un'altra chat
- **WHEN** si preme Ctrl+J
- **THEN** a fuoco va A

#### Scenario: in una finestra-gruppo ⌘J va dove va il clic sulla riga
- **GIVEN** su `:13334` una finestra `?space=<G>` con A nel gruppo G e B nel gruppo Principale, entrambe ferme su un permesso, e il fuoco su A
- **WHEN** si preme ⌘J
- **THEN** la tab a fuoco è B, il gruppo attivo è Principale e la query dice `space=space:default`
- **WHEN** si preme ⌘J di nuovo
- **THEN** la tab a fuoco è A e il gruppo attivo è di nuovo G

#### Scenario: una meta fissata con la tab in un altro gruppo
- **GIVEN** la stessa finestra `?space=<G>`, con B fissata e la sua tab nel gruppo Principale
- **WHEN** si preme ⌘J
- **THEN** la tab a fuoco è B e il gruppo attivo è Principale
- **WHEN** dopo essere tornati su A si clicca la tessera di B
- **THEN** la tab a fuoco è di nuovo B, nel gruppo Principale

#### Scenario: una tessera progetto o browser con la tab in un altro gruppo
- **GIVEN** la finestra `?space=<G>`, con un progetto e un browser fissati e le loro tab nel gruppo Principale
- **WHEN** si clicca la tessera del progetto
- **THEN** il gruppo attivo è Principale e la tab del progetto è attiva
- **WHEN** di nuovo in `?space=<G>` si clicca la tessera del browser
- **THEN** il gruppo attivo è Principale e la tab del browser è attiva

#### Scenario: nella finestra normale ⌘J commuta la griglia sul gruppo della meta
- **GIVEN** su `:13334` una finestra senza `?space=`, con A nel gruppo G e B nel gruppo Principale, entrambe ferme su un permesso, la finestra su Principale e il fuoco su B
- **WHEN** si preme ⌘J
- **THEN** la tab a fuoco è A, il gruppo attivo è G e la URL non ha `space`
- **WHEN** si preme ⌘J di nuovo
- **THEN** la tab a fuoco è B e il gruppo attivo è di nuovo Principale

#### Scenario: l'accordo passa anche da una pane browser
- **WHEN** la tabella decisionale dei tasti riceve Ctrl+J (`chords.rs`)
- **THEN** l'accordo è inoltrato alla webview principale come `key:'j'`

### Requirement: CHAT-WAIT-04 — Sul telefono la stessa coda è una porta in fondo

La fila in fondo al telefono (`MobileChromeBar`) SHALL avere una porta «Chat
ferme», prima del Profilo, con il glifo `Hourglass` della sezione «Attende te».

- Il numero sulla porta SHALL essere la lunghezza della coda di CHAT-WAIT-03,
  letta dallo stesso store: numero e mete non possono divergere, e una chat
  fissata dentro un progetto conta una volta.
- Una chat con una domanda appuntata SHALL contare (dal 25/12), dopo le chat
  ferme e una volta sola: se una riga mostra «?1» la porta non dice zero. Riga e
  porta leggono lo stesso conto (`questionsByChat`).
- Premerla SHALL fare lo stesso passo di ⌘J (evento `topics:next-waiting`).
- A coda vuota la porta SHALL restare al suo posto, ABILITATA, e premerla
  SHALL aprire la pagina Da guardare (il Now dell'Inbox, evento
  `topics:open-inbox`) invece di restare muta (mobile-chrome-feedback A5): le
  altre porte NON SHALL spostarsi quando il numero cambia.
- A coda vuota la porta SHALL dire dove porta: il nome e il numero della
  campanella («Da guardare», e quante cose ci sono dentro), dalla stessa lettura.
- Il nome accessibile della porta SHALL portare il numero, zero compreso
  («Chat ferme ad aspettarti: 3», «Da guardare: 0»): il numero sulla porta è solo
  disegnato, e il titolo resta il suggerimento.
- Le parole SHALL distinguere i due conti: la porta dice le chat FERME, la
  campanella quante cose da guardare sono «da decidere» (card, decisioni,
  domande). Due numeri diversi non SHALL avere lo stesso nome.
- Il Profilo SHALL restare l'ultima porta; ogni porta SHALL restare almeno 44 px
  e la fila SHALL continuare a seguire la curva dello schermo agli estremi.

#### Scenario: la porta porta alle due in attesa
- **GIVEN** su `:13334` un viewport da telefono e le tre chat di CHAT-WAIT-03
- **THEN** `mobile-chrome-waiting` mostra `2`
- **AND** il suo nome accessibile è «In attesa, 2»
- **WHEN** la si preme due volte
- **THEN** a fuoco va la prima meta e poi la seconda, e mai la chat al lavoro

#### Scenario: a zero è viva, apre l'Inbox e non sposta niente
- **GIVEN** nessuna chat in attesa
- **THEN** `mobile-chrome-waiting` è abilitata, e il suo nome accessibile è «In attesa, 0»
- **WHEN** la si preme
- **THEN** si apre il pannello Inbox sul Now (`inbox-panel-now`)
- **AND** le cinque porte hanno la stessa larghezza di quando il numero è `2`

### Requirement: CHAT-FORK-01 — Diramare crea una chat NUOVA con la stessa storia, e l'originale non cambia

`POST /api/topics/:id/fork` (`server/routes/fork.ts`, nuovo) SHALL creare, in
UNA transazione:

- un topic nuovo, con un `sessionKey` suo, che eredita dall'originale
  `provider`, `model`, `effort`, `autonomyLevel`, `fastMode`, `topicsRouting`,
  `projectPath`, `worktreeId`, `systemPrompt`, `contextFiles`,
  `disabledContextSources`, `color` e `icon`. NON SHALL ereditare
  `pinnedMessages`, `mcpPolicy`, `muted`, `browserState`, `initialMessage` né
  l'obiettivo. Il nome è `name` del corpo, o `«<nome> (ramo)»` se manca;
- la copia del RAMO ATTIVO dell'originale (`loadActiveThread(sk, { withBlocks: true })`,
  `server/utils.ts:1300`) dalla radice al punto del ramo compreso, con id nuovi,
  `parentId` rimappati sulla riga copiata precedente e `branchIndex` 0, e per
  ogni riga contenuto, blocchi, strumenti, allegati, pensiero, autore, orari,
  modello e latenza. Le righe `partial` NON SHALL essere copiate. Il consumo
  (`costCents`, i token di prompt e di risposta, i tre token di cache) NON
  SHALL essere copiato: per le copie nessuno ha chiamato un modello, e ogni
  cifra di spesa (dashboard, profilo, consumo per progetto e per persona)
  somma `messages` su tutte le sessioni, quindi copiato conterebbe due volte;
- una riga in `chat_forks` con la madre, il suo nome, l'ultima riga copiata e
  il modo del runtime (CHAT-FORK-03).

Il punto del ramo SHALL essere l'ultima risposta `assistant` finita del ramo
attivo che non porti il marchio della macchina (`hasMachineMark`,
`shared/prompt-number.ts:18`): un avviso di background o una riga di stop sono
righe `assistant` scritte da Topics, non risposte, e non SHALL essere il punto.

Un `/clear` sul ramo SHALL azzerare `parent_ref` e `parent_at` della sua riga in
`chat_forks`: una chat svuotata non riprende la storia di nessuno.

Le righe dell'originale NON SHALL cambiare: né i messaggi, né
`active_branches`, né la riga della sua sessione presso il fornitore.

La rotta SHALL rifiutare, PRIMA di scrivere qualunque cosa:

- topic inesistente: 404;
- coordinatore globale (`isGlobalOrchestratorSession`): 403
  `orchestrator_topic_invariant`, come `server/routes/edit.ts:248-253`;
- turno in corso sull'originale (`isStreaming`): 409 `turn_in_progress`;
- runtime senza strada (CHAT-FORK-03 dice `null`): 409 `fork_unsupported`;
- nessuna risposta finita nel ramo attivo: 400 `nothing_to_fork`.

Riuscita: 201 col topic proiettato (con `forkedFrom`, CHAT-FORK-05) e il
broadcast `topic:created`.

Dove cambiarla: scelta 1 (il punto del ramo), scelta 3 (`projectPath` e
`worktreeId`: con il «no» il ramo riceve una worktree nuova dal ramo git della
madre), scelta 4 (il 409 `turn_in_progress`).

#### Scenario: stessa storia, e l'originale resta com'era
- **GIVEN** un topic con 3 turni (6 righe) nel ramo attivo e una risposta alternativa non attiva sotto il secondo prompt
- **WHEN** si chiama `POST /api/topics/:id/fork`
- **THEN** la risposta è 201 e `GET /api/history/<sessionKey del ramo>` dà 6 righe con gli stessi ruoli e contenuti, nello stesso ordine, e nessun id in comune con l'originale
- **AND** `GET /api/history/<sessionKey dell'originale>` dà le stesse righe, con gli stessi id, di prima della chiamata

#### Scenario: il ramo eredita come lavora, non cosa ricorda la pagina
- **GIVEN** un topic con modello, effort, autonomia, progetto e worktree scelti, un messaggio fissato e `mcpPolicy` `bridge-only`
- **WHEN** lo si dirama
- **THEN** il topic nuovo ha lo stesso modello, effort, autonomia, `projectPath` e `worktreeId`
- **AND** ha `pinnedMessages` vuoto e `mcpPolicy` nullo

#### Scenario: la copia non spende
- **GIVEN** un topic la cui risposta ha costato 500 centesimi, con 100.000 token di prompt e 40.000 di cache
- **WHEN** lo si dirama
- **THEN** il costo misurato e i token del profilo (`computeProfileStats`) e i totali per progetto (`projectUsage`) sono gli stessi di prima
- **AND** la copia della risposta ha lo stesso modello e la stessa latenza, e nessun costo né token

#### Scenario: una riga a metà non si copia
- **GIVEN** un ramo attivo che finisce con una risposta finita seguita da una riga `partial` rimasta da uno stream perso
- **WHEN** lo si dirama
- **THEN** la copia finisce alla risposta finita, e la riga `partial` non c'è

#### Scenario: un avviso di background in coda non è il punto
- **GIVEN** un ramo attivo che finisce con una risposta finita seguita da un avviso di background (riga `assistant` con un blocco `background-notice`)
- **WHEN** lo si dirama
- **THEN** la copia finisce alla risposta, l'avviso non c'è, e `forkedFrom.atMessageId` è la copia della risposta

#### Scenario: durante un turno non si dirama
- **GIVEN** un topic con un turno in corso
- **WHEN** si chiama la rotta
- **THEN** la risposta è 409 con `code: "turn_in_progress"`
- **AND** il numero di topic e le righe dell'originale non cambiano

#### Scenario: il coordinatore non si dirama
- **GIVEN** la chat del coordinatore globale
- **WHEN** si chiama la rotta
- **THEN** la risposta è 403 con `code: "orchestrator_topic_invariant"`

### Requirement: CHAT-FORK-02 — La sessione Claude Code del ramo nasce da quella della madre, fissata al punto del ramo

Per un ramo con runtime `claude-cli`, alla creazione la rotta SHALL leggere
l'id di sessione della madre (`claude_code_sessions`) e il suo transcript,
dovunque la CLI l'abbia archiviato (`findClaudeTranscript`,
`scripts/lib/usage/claude-transcript-path.ts`: prima sotto la cwd attuale della
madre, poi in ogni cartella di `~/.claude/projects`; una madre spostata di
progetto dopo i suoi turni ha il transcript sotto la cwd di prima, e la CLI la
riprende lo stesso), prendere
come `parent_at` l'`uuid` dell'ultima riga `type: "assistant"` non
`isSidechain`, coniare l'uuid del ramo e scriverlo in
`claude_code_sessions(sessionKey del ramo, uuid del ramo)` con `import_offset`
nullo e in `chat_forks.branch_ref`.

`parent_ref` SHALL restare nullo, e la rotta NON SHALL scrivere né la riga in
`claude_code_sessions` né `branch_ref`, quando:

- la madre non ha sessione, o il transcript non c'è, o non contiene una
  risposta;
- una riga del ramo attivo, dalla radice al punto, ha `branch_index > 0`
  (Modifica o Rigenera: risposte stateless, `server/routes/edit.ts:131-135`,
  che la sessione della CLI non ha mai visto);
- dopo il punto il ramo attivo ha altre righe oltre agli avvisi di background
  (una riga `partial`, un prompt senza risposta, una riga di stop);
- il testo del punto, spazi ai bordi e righe `MEDIA:` in coda esclusi, non
  finisce col testo dell'ultima riga `assistant` del transcript (anch'esso senza
  le righe `MEDIA:` in coda), o quella riga non ha testo.

In quei casi il ramo parte fresco: lo spawn conia la sessione con `isNew` vero e
il suo primo messaggio porta il riepilogo del database (CCLI-06), cioè la storia
copiata. Il modello del ramo non SHALL conoscere turni che la chat del ramo non
mostra.

Allo spawn (`server/providers/claude-code.ts:2427-2512`), con `parent_ref`
presente, la sessione del ramo UGUALE a `branch_ref` e il transcript DEL RAMO
assente, l'argv SHALL finire con
`--resume <madre> --resume-session-at <parent_at> --fork-session --session-id <ramo>`
(`buildClaudeArgs`, `server/providers/claude/args.ts:374`), SENZA il prologo
di riepilogo (`needsHistoryReplay` falso, `claude-code.ts:2570`): la memoria
arriva dalla CLI, e il riepilogo la duplicherebbe. Con il transcript del ramo
presente l'argv SHALL finire con `--resume <ramo>` e SENZA `--fork-session`:
rifare il fork su un id che esiste è un errore della CLI (misurato il 28/09,
«Session ID … is already in use.», exit 1).

Il fork SHALL avvenire al più una volta. Il primo `system/init` dello spawn
col fork SHALL consumarlo: `parent_ref` e `parent_at` diventano nulli, come al
`thread.started` di un turno `fork` di Codex (CODEX-02). Il controllo sul
transcript del ramo guarda solo la cwd attuale, e la cwd di una chat cambia
(`/project open`, `open_project`, l'autoBind, un PATCH di `projectPath`):
senza il consumo un ramo spostato di progetto rifaceva il fork dalla madre, e
il modello perdeva i turni del ramo senza riepilogo (misurato su CLI 2.1.284,
secondo giro delle verifiche). Una sessione del ramo dimenticata
(`/clear`, il reap della worktree, il recupero da sessione persa) SHALL farlo
ripartire con un uuid diverso da `branch_ref`, quindi con `--session-id` e il
riepilogo di ciò che il database ha in quel momento, MAI con `--fork-session`:
rifatto, il fork riporterebbe la storia della madre in una chat svuotata, o
toglierebbe al modello i turni del ramo (misurato su CLI 2.1.284: il fork
rifatto con lo stesso id da un'altra cwd esce 0).

Se l'avvio del ramo è rifiutato perché la sessione madre non c'è più (i motivi
di `SESSION_NOT_FOUND_PATTERNS`, `claude-code.ts:616`), perché il punto non c'è
nel suo transcript («No message found with message.uuid of: <uuid>», exit 1,
misurato su CLI 2.1.284) o perché la CLI non conosce `--fork-session` o
`--resume-session-at`, il recupero (`markMissingSessionRecovery`,
`claude-code.ts:3318`) SHALL dimenticare la sessione del ramo. Il turno SHALL
ripartire fresco col riepilogo, UNA volta, senza riprovare il fork.

Le due bandiere SHALL stare in `CRITICAL_CLAUDE_FLAGS`
(`server/providers/claude/cli-compat.ts:80`) e nello snapshot dell'argv
(CCLI-07).

#### Scenario: il primo avvio del ramo dirama
- **GIVEN** un ramo con `parent_ref` = P, `parent_at` = U, `branch_ref` = C, la sua sessione uguale a C, e nessun transcript per C
- **WHEN** si monta l'argv del suo spawn
- **THEN** l'argv contiene, in quest'ordine, `--resume P --resume-session-at U --fork-session --session-id C`
- **AND** il primo messaggio NON porta il prologo di riepilogo

#### Scenario: dal secondo avvio è una chat qualunque
- **GIVEN** lo stesso ramo, con il transcript di C ormai su disco
- **WHEN** si monta l'argv di un nuovo spawn
- **THEN** l'argv finisce con `--resume C`
- **AND** non contiene `--fork-session` né `--resume-session-at`

#### Scenario: un ramo spostato di progetto dopo il suo primo avvio riprende la sua sessione
- **GIVEN** un ramo il cui primo spawn col fork ha ricevuto `system/init`
- **WHEN** la chat passa a un altro progetto e si monta l'argv del suo spawn nella cwd nuova, dove il transcript del ramo non c'è
- **THEN** l'argv finisce con `--resume C` e non contiene `--fork-session`
- **AND** `parent_ref` del ramo è nullo

#### Scenario: una madre spostata di progetto dopo i suoi turni si dirama
- **GIVEN** una chat Claude Code il cui transcript sta sotto la cwd di prima, e il cui `projectPath` è ora un altro
- **WHEN** la si dirama
- **THEN** `parent_ref` è la sua sessione e `parent_at` l'uuid della sua ultima risposta

#### Scenario: la madre non aveva una sessione
- **GIVEN** un topic Claude Code con messaggi e nessuna riga in `claude_code_sessions` (per esempio una storia seminata)
- **WHEN** lo si dirama e si manda il primo messaggio nel ramo
- **THEN** prima del primo spawn il ramo non ha una riga in `claude_code_sessions`
- **AND** lo spawn del ramo usa `--session-id` senza `--fork-session`, al primo tentativo
- **AND** il primo messaggio porta il riepilogo della storia copiata

#### Scenario: con Rigenera attivo sulla madre il ramo parte dal riepilogo
- **GIVEN** una chat Claude Code con sessione e transcript, la cui ultima risposta visibile è stata rigenerata (riga con `branch_index` 1 nel ramo attivo)
- **WHEN** la si dirama
- **THEN** `parent_ref` del ramo è nullo e il ramo non ha una riga in `claude_code_sessions`
- **AND** lo spawn del ramo usa `--session-id` col riepilogo, senza `--fork-session`

#### Scenario: con un turno tagliato in coda il ramo parte dal riepilogo
- **GIVEN** una chat Claude Code il cui ramo attivo finisce con una risposta finita, un prompt e una riga `partial` rimasta da uno stream perso
- **WHEN** la si dirama
- **THEN** la copia finisce alla risposta finita e `parent_ref` del ramo è nullo

#### Scenario: la madre è sparita fra il clic e il primo messaggio
- **GIVEN** un ramo con `parent_ref` valorizzato e `branch_ref` = C, e il transcript della madre cancellato
- **WHEN** il primo spawn del ramo viene rifiutato con «No conversation found with session id»
- **THEN** la sessione del ramo viene dimenticata
- **AND** lo spawn successivo usa `--session-id` con un uuid diverso da C, col riepilogo, e non contiene `--fork-session`

#### Scenario: il punto non c'è più nel transcript della madre
- **GIVEN** un ramo con `parent_at` = U, e un transcript della madre che non contiene U
- **WHEN** il primo spawn del ramo viene rifiutato con «No message found with message.uuid of: U»
- **THEN** il rifiuto è letto come recupero, non come crash
- **AND** lo spawn successivo usa `--session-id` col riepilogo, e non contiene `--fork-session`

#### Scenario: `/clear` sul ramo non riporta la storia della madre
- **GIVEN** un ramo con `parent_ref` = P e `branch_ref` = C, con o senza turni suoi
- **WHEN** si fa `/clear` nel ramo e poi si manda un messaggio
- **THEN** lo spawn usa `--session-id` con un uuid diverso da C e non contiene `--fork-session` né `--resume P`
- **AND** il messaggio non porta né la storia della madre né un riepilogo

#### Scenario: la sessione del ramo persa dopo i suoi turni
- **GIVEN** un ramo che ha fatto 2 turni suoi, e la sua riga in `claude_code_sessions` cancellata (reap della worktree, `forgetBoundSessions`)
- **WHEN** si manda un messaggio nel ramo
- **THEN** lo spawn usa `--session-id` senza `--fork-session`
- **AND** il messaggio porta il riepilogo della storia copiata e dei 2 turni del ramo

#### Scenario: sul filo l'originale non cambia
- **GIVEN** una chat Claude Code vera con due turni, e lo `shasum` del suo transcript
- **WHEN** la si dirama e si fa un turno nel ramo
- **THEN** lo `shasum` del transcript della madre è lo stesso
- **AND** il ramo risponde su un fatto detto solo nella madre

### Requirement: CHAT-FORK-03 — Ogni runtime ha la sua strada, e chi non ce l'ha non offre la voce

Una funzione pura `forkModeFor(providerName)` in `shared/chat-fork.ts` SHALL
essere l'unica tabella, letta dal server e dal client:

- `claude-code` e `claude-code-team` → `claude-cli` (CHAT-FORK-02);
- `codex` → `codex-cli` (CODEX-02);
- `topics` (anche il vecchio `topics:<modello>`), `claude`, `openai` →
  `db-history`: rileggono la storia della propria sessione dal database a ogni
  turno (il nativo con `nativeHistorySource`,
  `server/providers/native/history-source.ts:22`, blocchi e strumenti
  compresi), quindi la storia copiata è la loro memoria e non serve altro;
- gli endpoint diretti, cioè ogni nome col prefisso `direct-`
  (`isDirectProviderName`, `shared/direct-endpoints.ts:83`) → `db-history`:
  `OpenAICompatibleProvider` ha la capacità `history` ed è `history-aware`
  come `openai` (`server/providers/openai-compatible.ts:79-81`);
- ogni altro nome, oggi gli agenti ACP → `null`: tengono una
  sessione loro fuori da Topics, e un `sessionKey` nuovo partirebbe vuoto sotto
  una chat che mostra la storia.

Il server SHALL decidere sul fornitore RISOLTO del topic
(`server/providers/resolve-topic-provider.ts`), non sulla colonna. Il client
con `provider` nullo SHALL mostrare la voce e lasciar decidere il server.

#### Scenario: la tabella
- **WHEN** si chiama `forkModeFor` con `claude-code`, `claude-code-team`, `codex`, `topics`, `topics:opus`, `claude`, `openai`, `direct-x`, `jcode`
- **THEN** le risposte sono `claude-cli`, `claude-cli`, `codex-cli`, `db-history`, `db-history`, `db-history`, `db-history`, `db-history`, `null`

#### Scenario: il ramo nativo ricorda
- **GIVEN** un topic sul runtime nativo diramato dopo 2 turni
- **WHEN** il nativo legge la storia del ramo (`nativeHistorySource` sul `sessionKey` del ramo)
- **THEN** riceve le 4 righe copiate, con le chiamate agli strumenti delle risposte

#### Scenario: un fornitore senza strada
- **GIVEN** un topic su `jcode`
- **WHEN** si chiama la rotta
- **THEN** la risposta è 409 con `code: "fork_unsupported"`
- **AND** la barra dei suoi messaggi non ha `msg-action-fork`

### Requirement: CHAT-FORK-04 — La voce sul messaggio e `/fork [testo]` aprono il ramo, e il testo ne è il primo messaggio

Nella barra delle azioni del messaggio (`MessageBubble.tsx`, accanto a
Rigenera, `:420-429`) SHALL esserci un bottone `data-testid="msg-action-fork"`,
icona `GitBranch` di lucide, con `title` e `aria-label` tradotti («Dirama in una
nuova chat»). SHALL comparire solo sull'ultima parola della chat, `lastWord`
(`client/src/components/Chat/MessageList.tsx:470`, cioè l'ultima riga del ramo
attivo saltando gli avvisi di background in coda, come fa `isLastAssistant` per
Riprova, `:2052`), quando è una risposta `assistant` non `partial` e non una
riga della macchina. Durante un turno l'ultima parola è la risposta in corso, e
la voce non c'è; dopo un turno tagliato è la riga di stop, e la voce non c'è.
NON SHALL comparire sul coordinatore né quando `forkModeFor` dice `null`.

Il composer SHALL offrire `/fork` (voce in `SLASH_COMMANDS`,
`client/src/components/Chat/slashCommands.ts:33`, gestita in
`handleSlashCommand`, `ChatPane.tsx:965`). `/fork` NON SHALL essere in
`CLI_BUILTINS` (`server/context/adapt.ts:93`): non arriva mai alla CLI.

Voce e comando SHALL fare la stessa cosa: chiamare la rotta di CHAT-FORK-01,
aprire il ramo come tab permanente col fuoco (`topics:open-topic` con la
proiezione del server, `client/src/hooks/usePanelLifecycle.ts:1547-1583`) e,
se `/fork` ha un testo, spedirlo come primo messaggio del ramo con
`sendMessage(<sessionKey del ramo>, testo)`, la stessa strada di ogni invio.
Senza testo il ramo si apre col composer vuoto.

Un rifiuto SHALL comparire come esito del comando, tradotto per codice
(`turn_in_progress` → «Aspetta la fine del turno»; `fork_unsupported` →
«Questa chat non si può diramare»), e NON SHALL spedire niente né aprire tab.

Dopo il ramo le due chat SHALL andare ognuna per conto suo: un turno in una non
cambia la storia né la sessione dell'altra.

Dove cambiarla: scelta 1 (su quale riga sta la voce), scelta 2 (come si apre
il ramo), scelta 4 (voce assente e risposta di `/fork` durante un turno).

#### Scenario: la voce sta sull'ultima risposta finita
- **GIVEN** una chat con 2 turni finiti
- **WHEN** si passa sulla prima e sull'ultima risposta
- **THEN** `msg-action-fork` c'è solo sull'ultima
- **AND** non c'è su nessun messaggio dell'utente

#### Scenario: chat che finisce con un avviso di background: la voce sta sull'ultima risposta
- **GIVEN** una chat con 2 turni finiti seguiti da un avviso di background (riga `assistant` con un blocco `background-notice`)
- **WHEN** si passa sull'ultima risposta
- **THEN** `msg-action-fork` c'è, sulla risposta e non sull'avviso
- **AND** premendolo il ramo mostra i 4 messaggi dei 2 turni, senza l'avviso

#### Scenario: diramare dalla voce
- **GIVEN** una chat con 2 turni seminati (4 messaggi)
- **WHEN** si preme `msg-action-fork` sull'ultima risposta
- **THEN** la sidebar ha un topic nuovo «<nome> (ramo)», aperto e col fuoco, che mostra gli stessi 4 messaggi
- **AND** `GET /api/history` della chat d'origine dà ancora 4 messaggi

#### Scenario: `/fork` con un testo
- **GIVEN** una chat con 1 turno finito
- **WHEN** si scrive `/fork prova un'altra strada` e si invia
- **THEN** si apre il ramo, e il suo primo messaggio dopo la storia copiata è «prova un'altra strada»
- **AND** nella chat d'origine quel testo non compare

#### Scenario: `/fork` durante un turno
- **GIVEN** una chat con un turno in corso
- **WHEN** si invia `/fork`
- **THEN** compare «Aspetta la fine del turno»
- **AND** non nasce nessun topic e non si apre nessuna tab

### Requirement: CHAT-FORK-05 — Il ramo dice da dove viene, senza scriverlo nella conversazione

`Topic` SHALL portare
`forkedFrom?: { topicId: string | null; name: string; atMessageId: string }`,
proiettato dal server da `chat_forks` su `GET /api/topics`,
`GET /api/topics/:id` e `topic:created`, e assente per i topic che non sono
rami.

`MessageList` SHALL disegnare, subito dopo la riga `atMessageId`, un divisore
`data-testid="fork-origin-divider"` con «Diramata da <nome>». Il nome SHALL
aprire la chat d'origine (`topics:open-topic`); se l'origine non esiste più il
nome resta testo, senza collegamento. Se la riga `atMessageId` viene cancellata
nel ramo (CHAT-CONV-02) il divisore sparisce, senza errori.

Il divisore NON SHALL essere una riga di `messages`: non entra nella storia
consegnata al fornitore (HISTBUILD-01), nell'esportazione (CHAT-CONV-03) né nei
conteggi dei messaggi.

#### Scenario: il segno sta dove finisce la storia copiata
- **GIVEN** un ramo nato da «Refactor login» dopo 2 turni, con un turno nuovo fatto nel ramo
- **WHEN** si apre il ramo
- **THEN** `fork-origin-divider` sta fra la seconda risposta e il terzo prompt, e dice «Diramata da Refactor login»
- **AND** premendo il nome si apre «Refactor login»

#### Scenario: il punto dentro una corsa di strumenti
- **GIVEN** un ramo la cui storia copiata finisce con due righe di soli strumenti, che la lista disegna come UN elemento
- **WHEN** si apre il ramo
- **THEN** `fork-origin-divider` c'è, sotto quell'elemento

#### Scenario: l'origine cancellata
- **GIVEN** un ramo, e la riga della sua chat d'origine tolta da `topics` (chiudere una chat la archivia e la riga resta: l'origine archiviata si apre ancora dal nome)
- **WHEN** si legge il ramo (`GET /api/topics/:id`, `GET /api/topics`)
- **THEN** `forkedFrom.topicId` è nullo e `forkedFrom.name` è il nome dell'origine

#### Scenario: il segno non è conversazione
- **GIVEN** lo stesso ramo
- **WHEN** si esporta la conversazione e si conta `GET /api/history` del ramo
- **THEN** il file e il conteggio non contengono «Diramata da»

### Requirement: BGVIS-01 — Una chat in background ha un glifo suo, diverso da «risponde» e da «aspetta te»

Quando una chat non ha un turno aperto ma il suo ultimo turno ha lasciato lavoro
in background (riga `state:"background"` di `/api/topics/streaming`), la riga di
sidebar, la sua tab e, a cartella chiusa, il roll-up del progetto SHALL mostrare
il glifo `background`: lo stesso anello di `OrbitLoader`
(`client/src/components/Layout/StreamingIndicator.tsx:94`), arco **grigio**
(`text-app-text-tertiary`) che gira **lento**, reso da `LoaderSlot` con
`data-loader-state="background"`.

È un terzo stato e non va confuso con gli altri due: l'anello blu che gira dice
«sta rispondendo, l'invio si accoda», l'ambra ferma dice «tocca a te». Qui
nessuna delle due è vera: la chat è libera e il lavoro gira da sé.

Precedenza, sulla stessa riga o sullo stesso progetto: `waiting` (ambra) >
`working` (blu) > `background` (grigio). Con `prefers-reduced-motion` l'arco
SHALL stare fermo, come `.animate-orbit-spin` (`client/src/index.css:2900`).

Il tooltip SHALL dire quanti lavori e che la chat è libera (chiavi i18n it/en).
`ProjectElapsed` (`Sidebar/TopicTree.tsx:1295`) NON SHALL contare il lavoro in
background: misura il turno più vecchio in corso, e questo non è un turno.

Dove cambiarla: scelta 1 del blocco «Da decidere». Con «no» il glifo diventa lo
stesso `working` blu, e cade lo scenario «non si confonde».

#### Scenario: la riga di sidebar di una chat in background
- **GIVEN** `/api/topics/streaming` che risponde una sola riga
  `{topicId: T, state: "background", tasks: [2 task]}`
- **WHEN** la sidebar mostra la chat T
- **THEN** la riga di T contiene `[data-loader-state="background"]`
- **AND** non contiene `[data-loader-state="working"]` né `[data-loader-state="waiting"]`

#### Scenario: la tab e il progetto chiuso dicono lo stesso
- **GIVEN** la chat T in background, aperta in una tab, dentro il progetto P
- **WHEN** la cartella di P è chiusa in sidebar
- **THEN** la tab di T e la riga di P mostrano `[data-loader-state="background"]`

#### Scenario: un turno vero vince sul background
- **GIVEN** il progetto P con la chat T in background e la chat U che sta rispondendo
- **WHEN** la cartella di P è chiusa
- **THEN** la riga di P mostra `[data-loader-state="working"]`

### Requirement: BGVIS-02 — Il background non entra negli insiemi di streaming

Il lavoro in background SHALL essere uno stato **a parte** nello store dei
segnali (`client/src/state/signals.ts`). La risposta del poll
(`client/src/state/useSignalsSync.ts:110-139`) SHALL scrivere, nello stesso
giro, `backgroundWorkSessions` (per sessione, letto dal composer, invariato) e
il lavoro per topic `{sessionKey, tasks, lastSignalAt}` letto dai glifi, dalla
riga in chat e dagli agenti attivi (anche quello che una riga di turno porta in
`background`, BGVIS-05; quello no nell'insieme per sessione). `dropBackgroundWork(sessionKey)`
(`signals.ts:627`) SHALL svuotare entrambi.

Una chat in background NON SHALL entrare in `liveStreamTopics` né in
`hydratedStreamTopics`, e `useTopicLoading` (`signals.ts:1041`) SHALL restare
falso per lei. Altrimenti `reconcileServerStreams` e il composer la
tratterebbero come un turno in volo: invio bloccato o accodato, e una
riapertura fantasma del turno.

#### Scenario: l'invio resta libero
- **GIVEN** la chat T in background, composer con del testo
- **WHEN** si preme invio
- **THEN** il messaggio parte come in una chat a riposo (`decideComposerAction`
  → `send`, `client/src/components/Chat/composerAction.ts:78`), non si accoda

#### Scenario: lo Stop spegne tutto subito
- **GIVEN** la chat T in background, composer vuoto
- **WHEN** si preme lo Stop del composer e la route risponde `ok`
- **THEN** glifo, riga in chat e riga fra gli agenti attivi spariscono senza
  aspettare il poll successivo

### Requirement: BGVIS-03 — Le chat in background contano fra gli agenti attivi

`activeAgentRowsFrom` (`client/src/state/signals.ts:1313`) SHALL restituire,
oltre a `working`, `awaitingInput` e `finished`, un gruppo `background`: una riga
per chat (mai per task), solo per le chat a schermo (`visibleTopicSignalIds`),
mai anche in `working`. `Sidebar/AgentLines.tsx` SHALL mostrarlo sotto
un'intestazione propria («In background»), righe con
`data-testid="background-agent-row"`.

Il numero sul pulsante del menu (`Sidebar/IdentityBlock.tsx:189`) e la coda
della riga «Agenti attivi» SHALL contare `working + background`, calcolati da
una sola funzione sulle stesse righe, così numero ed elenco non possono
divergere (STATUSLINE-05).

Dove cambiarla: scelta 2 del blocco «Da decidere». Con «no» il gruppo resta
nell'elenco ma il numero torna `working.length`, come per `awaitingInput` e
`finished`.

#### Scenario: una chat in background è un agente attivo
- **GIVEN** la chat T con la sessione S in background, nessun turno aperto
- **WHEN** si calcola `activeAgentRowsFrom`
- **THEN** `background` contiene una riga `{id: T, kind: "topic"}`
- **AND** `working` non contiene T
- **AND** il numero sul pulsante del menu vale 1

#### Scenario: una chat archiviata non conta
- **GIVEN** la chat T in background ma archiviata
- **WHEN** si calcola `activeAgentRowsFrom`
- **THEN** `background` è vuoto

### Requirement: BGVIS-04 — In chat una riga dice chi si sta aspettando

Il server SHALL aggiungere alla riga `background` di `/api/topics/streaming` i
campi `tasks: {type, description}[]` e `lastSignalAt`, letti da `pp.background`
(`server/providers/claude/background-work.ts:59-70`) con una sonda nuova del
provider accanto a `backgroundState` (`server/providers/claude-code.ts:2786`) e
riportati da `backgroundStatusRows` (`server/providers/background-probes.ts:95`,
tipo `StreamingStatusRow`). Una `description` vuota SHALL ripiegare su `type`,
come fa già `claude-code.ts:2902`. La sonda SHALL riportare i task solo quando
`backgroundState` vale `running` (`hasLiveTasks`,
`server/providers/claude/background-work.ts:172`), e `[]` in `wake-queued`: una
lista oltre `BACKGROUND_WORK_CAP_MS` è già data per persa dal server e non va
mostrata come lavoro in corso. Un cron di sessione armato entro lo stesso tetto
(card 8b53d9d1) SHALL comparire fra i `tasks` come `{type: "cron", description:
"<schedule> (cron)"}`, e `lastSignalAt` non SHALL mai precedere l'armo: senza,
una chat che aspetta solo il suo cron mostrerebbe «sta per riprendere» per due
ore. Nessuna scrittura: DB, processo e orologi non cambiano.

Una card della board che la chat ha aperto SHALL contare fra i lavori attesi
(riga e sidebar leggono `isAwaitedCard`, `client/src/lib/taskCardState.ts`) solo
se qualcuno la sta davvero lavorando: in `todo`, perché il dispatcher la
prenderà; in `in_progress`, solo con un `dispatchState` scritto. Una card spostata
in `in_progress` a mano o da un `update_task` di un sottoagente non ha nessun
agente sopra e nessuna sveglia arriverà (`card-outcome-wake`): contata, la riga
restava su per ore su una chat che non aveva niente in corso (17/11, chat
bdace50c, 5 h 03 m).

La chat SHALL mostrare, come ULTIMA RIGA DEL TRASCRITTO, sotto l'ultimo
messaggio (il `Footer` di Virtuoso in
`client/src/components/Chat/MessageList.tsx`, prima delle bolle in coda), una
riga `data-testid="background-work-line"`: «In attesa di N lavori in
background:» seguita dai nomi, troncati. La riga scorre con la conversazione e
NON SHALL stare nel blocco del composer: comparendo e sparendo lì spostava il
composer e toglieva altezza al trascritto (Attilio, 29/09: «L'indicatore del
lavoro in background [...] dovrebbe, in realtà, apparire in fondo ai messaggi
della chat, perché dove è, al momento, è un po' fastidioso»). Con la vista in
fondo, la riga che compare, cambia altezza o sparisce SHALL lasciare la lista
incollata al fondo; con la vista risalita a leggere, SHALL non spostare ciò che
si sta leggendo. Con `tasks` vuoto (stato `wake-queued`, il task ha
risposto e la CLI sta per riprendere) la riga SHALL dire che la chat sta per
riprendere. Oltre `WORK_STALE_AFTER_MS` (`client/src/state/workLongevity.ts:22`,
10 min) da `lastSignalAt` la riga SHALL aggiungere da quanto non arrivano
notizie, con lo stesso trattamento «stale» di `LabeledLoader`.

La riga NON SHALL portare un secondo Stop: lo Stop è già quello del composer a
campo vuoto (`composerAction.ts:79`), e due comandi per la stessa cosa si
leggono come due cose diverse.

#### Scenario: la riga elenca i task
- **GIVEN** `/api/topics/streaming` intercettato con `page.route`, una riga
  `background` per la chat T con i task «Verifica build» e «Monitor deploy»
- **WHEN** si apre T
- **THEN** `[data-testid="background-work-line"]` è visibile e contiene entrambi i nomi

#### Scenario: la riga è l'ultima del trascritto e il composer non si muove
- **GIVEN** la chat T aperta con dei messaggi, vista in fondo, nessun lavoro in background
- **WHEN** il poll successivo riporta T in background
- **THEN** la riga compare dentro lo scroller del trascritto, sotto l'ultimo
  messaggio e sopra il composer
- **AND** il blocco del composer (`chat-input-area`) ha la stessa y e la stessa
  altezza di prima, a meno di 0,5px, e la lista resta in fondo
- **WHEN** il poll successivo non riporta più T
- **THEN** la riga sparisce, il composer resta dov'era e la lista resta in fondo

#### Scenario: la riga che compare non sposta chi legge
- **GIVEN** la chat T risalita con la rotellina oltre 600px dal fondo
- **WHEN** il poll riporta T in background e la riga compare in fondo al trascritto
- **THEN** il primo messaggio visibile non si sposta di più di 0,5px nei trenta
  frame che seguono

#### Scenario: la riga sparisce quando il lavoro finisce
- **GIVEN** la chat T con la riga visibile
- **WHEN** il poll successivo non riporta più T
- **THEN** la riga sparisce, e anche il glifo `background`

#### Scenario: il server porta i task
- **GIVEN** un provider finto registrato che riporta la sessione S in background
  con due task, uno senza `description`
- **WHEN** si chiama `backgroundStatusRows`
- **THEN** la riga di S ha `tasks` di lunghezza 2, e il task senza descrizione
  porta il suo `type` come nome
- **AND** ha `lastSignalAt` numerico

### Requirement: BGVIS-05 — Il lavoro in background resta nominato anche con un turno aperto

Un turno nuovo NON chiude il lavoro che un turno precedente ha lasciato in
background: la riga `background-work-line` di BGVIS-04 SHALL restare in chat,
con il nome del lavoro, per tutta la vita del lavoro, anche mentre un turno
nuovo della stessa chat è aperto (che risponda o che aspetti una risposta), e
SHALL sparire solo quando il lavoro finisce.

Il caso da cui nasce (29/09, chat `topic:33966f4e`): un Bash in background
lanciato alle 20:57:54Z, il turno chiuso e la riga visibile; alle 21:17:15Z un
«?» ha riaperto il turno e la riga è sparita, mentre il Bash girava fino alle
21:23:29Z. `backgroundStatusRows` saltava ogni sessione che aveva già una riga di
turno, e il client non trovava più niente da mostrare.

- Il server (`withBackgroundWork`, `server/providers/background-probes.ts`) SHALL
  lasciare UNA riga per sessione: la riga del turno (`streaming` o `waiting`)
  porta il campo `background: {tasks, lastSignalAt}` quando la sessione ha
  ancora task nominati; le sessioni senza turno aperto restano righe
  `background` come in BGVIS-04. Con `tasks` vuoto (il lavoro ha risposto e un
  turno lo sta per raccogliere) la riga del turno NON SHALL portare `background`:
  un turno aperto lo dice già.
- Il client (`readStreamingSnapshot`, `client/src/state/backgroundWork.ts`) SHALL
  mettere quel lavoro nella mappa per topic (riga in chat, glifi, agenti attivi,
  con la precedenza di BGVIS-01 e BGVIS-03: il turno vince) e NON nell'insieme
  per sessione del composer: con un turno aperto lo Stop è quello del turno.
- Con un turno aperto il tooltip della riga NON SHALL dire che la chat è libera.

#### Scenario: il server tiene il lavoro sulla riga del turno
- **GIVEN** una sessione S il cui turno ha lanciato un Bash in background ed è finito
- **WHEN** si chiama `withBackgroundWork` senza turni aperti
- **THEN** c'è una riga `background` di S che nomina il Bash
- **WHEN** un messaggio apre un turno di S
- **THEN** c'è UNA sola riga di S, `streaming`, e il suo `background.tasks` nomina il Bash
- **WHEN** il Bash finisce (snapshot vuoto e `task_notification`)
- **THEN** la riga di S non porta più `background`

#### Scenario: la riga in chat attraversa il turno nuovo
- **GIVEN** una chat su una CLI finta, un turno che lancia il lavoro «BGKEEP-JOB» e finisce
- **WHEN** la riga `background-work-line` lo nomina e dal composer parte un
  messaggio che apre un turno
- **THEN** la riga resta, campionata ogni 50 ms nella pagina, per tutto il turno
  e oltre un giro del poll di `/api/topics/streaming` che risponde il turno aperto
- **AND** resta quando il turno finisce
- **WHEN** il lavoro finisce
- **THEN** la riga sparisce

### Requirement: BGVIS-06 — Un Monitor in corso si vede come Monitor, con da quanto gira, da subito

Il lavoro in background SHALL essere visibile per tutta la sua vita come in
Claude Code: ogni task nominato con la sua descrizione e da quanto gira, un
Monitor riconoscibile come tale, anche mentre il turno che l'ha armato è ancora
aperto, e SHALL sparire quando il lavoro finisce o scade.

Il caso da cui nasce (30/09, chat `topic:33966f4e`, CLI 2.1.285): il Monitor
«batch 4 results», armato alle 20:53:52Z e scaduto alle 21:13:53Z, restava nella
riga di BGVIS-04/05 come un generico «lavoro in background» (la CLI lo elenca
come `local_bash`), senza tempo, e compariva solo al poll successivo (15 s).

- Il tracker (`server/providers/claude/background-work.ts`) SHALL datare ogni
  task alla prima volta che lo vede (snapshot o `task_started`) e tenere quella
  data finché il task vive: lo snapshot che la CLI ristampa a ogni cambio NON
  SHALL azzerarla. Un task il cui `task_started` porta il `tool_use_id` di una
  chiamata `Monitor` SHALL uscire come `type: "monitor"`. Dopo un riavvio la
  data SHALL non essere più recente dell'ultima scrittura del figlio
  (`datedByLastWrite`): stdout non data le sue righe, e un tempo più corto del
  vero è meglio di uno più lungo.
- `BackgroundTaskSummary` (`shared/background-work.ts`) SHALL portare
  `startedAt` (epoch ms, facoltativo: un server più vecchio non lo manda).
- Ogni volta che l'insieme nominato cambia (un task entra o esce, un Monitor è
  riconosciuto) il server SHALL mandare `background:changed {topicId,
  sessionKey}` a tutte le finestre, e il client SHALL rileggere
  `/api/topics/streaming` subito invece di aspettare il giro dei 15 s.
- La riga `background-work-line` SHALL rendere ogni task come
  `data-testid="background-work-task"` con `data-type`: il Monitor con l'icona
  lucide `Activity` del tool Monitor (etichetta i18n `chat.background.monitor`),
  e accanto a ogni task con `startedAt` il tempo di corsa
  (`data-testid="background-work-running"`: secondi sotto il minuto, poi
  `formatElapsedCompact`). Stesso posto (ultima riga del trascritto), stesso aspetto.
- Nessuno Stop per singolo task: la CLI 2.1.286 ha la richiesta di controllo
  `stop_task` nel protocollo stream-json, ma che risponda in modalità `--print`
  non è verificato; lo Stop resta quello del composer.

#### Scenario: una chat vera, ripassata dal provider
- **GIVEN** lo stdout di 33966f4e fra le 20:53 e le 21:14Z, anonimizzato
  (`tests/fixtures/claude-cli-2.1.285-monitor-wakes.ndjson`), fatto passare da
  `handleStreamEvent` con le sveglie adottate
- **WHEN** la CLI stampa il `task_started` del Monitor, a turno aperto
- **THEN** `backgroundWorkDetail` lo nomina `{type: "monitor", description,
  startedAt}` con la data dello snapshot che l'ha elencato
- **AND** lo nomina uguale, stessa data, a turno chiuso, attraverso ogni sveglia
  e ogni turno aperto dopo, fino alla scadenza
- **WHEN** lo snapshot si svuota e il task riferisce (scadenza)
- **THEN** non nomina più niente

#### Scenario: la riga lo mostra durante il turno che l'ha armato, dopo, e lo toglie alla fine
- **GIVEN** una chat su una CLI finta (`helpers/fake-claude-monitor.ts`) un cui
  turno resta aperto e arma il Monitor «MONWATCH-JOB» subito dopo un poll di
  stato, a refresh di `stream:start` già passato: il poll dopo è a ~15 s, quindi
  solo il push `background:changed` può nominarlo in tempo
- **THEN** entro 5 s, con lo Stop del turno ancora visibile, la riga ha un
  `background-work-task` con `data-type="monitor"`, l'icona «Monitor» e un tempo
- **WHEN** il turno finisce
- **THEN** la riga lo nomina ancora
- **WHEN** il Monitor finisce (`stream ended`, con l'ultimo evento nella notifica)
- **THEN** la risposta ha un banner `source: "monitor"` che dice che quel Monitor
  è finito e come, con l'ultimo evento, e la riga sparisce

### Requirement: BGVIS-07 — Un comando lanciato con `run_command` è lavoro in background della chat

Un processo che l'agente lancia con il tool Topics `run_command` SHALL comparire
nella striscia sotto la chat (`SubAgentsStrip`, SUBSTRIP-01) come riga
`live-command-row` per tutta la sua vita, e SHALL sparire quando il processo
esce. La riga `background-work-line` di BGVIS-04/05/06 NON SHALL nominarlo: fino
al 07/10 lo nominavano tutte e due, e la chat di Prince of Persia mostrava Muse
due volte (chat-live-work).

Il caso da cui nasce (30/09, Attilio su una chat viva: «qua anche non sta uscendo
nessuna ui, non so che sta facendo»): il turno era finito, l'agente aveva
lanciato con `run_command` un ciclo che aspettava tre lavori («this topic gets a
message when it ends») e la chat aspettava lui. La riga leggeva solo le sonde dei
provider (`server/providers/background-probes.ts` → `claude/background-work.ts`:
Agent, Bash, Monitor della CLI), e un comando vive nel registro dei processi di
Topics (`server/routes/processes.ts`), non nella CLI: la chat non mostrava niente.

- Quali: OGNI comando della sessione ancora in corsa, con o senza sveglia dovuta,
  come Claude Code elenca ogni shell in background in corsa, TRANNE un server
  (senza sveglia e in ascolto su una porta), che la chat mostra come server e
  non aspetta (BGVIS-08). Lo dice il registro (`commandBackgroundWork` in
  `server/routes/processes.ts`), che `withBackgroundWork` riceve dalla route
  `/api/topics/streaming` accanto ai task del provider: con turno aperto nel
  campo `background` della riga del turno, senza in una riga `background`. Una
  sessione con soli comandi ha `lastSignalAt: 0` (nessuna notizia della CLI che
  possa invecchiare: il server guarda il processo da sé).
- Forma: `BackgroundTaskSummary` (`shared/background-work.ts`) con `type:
  "command"`, `description` = la `description` data a `run_command` (parametro
  facoltativo nuovo) oppure la prima riga del comando, tagliata
  (`commandLabel`), `startedAt` = l'avvio del processo, `processId` e `wakes`
  (la sua fine sveglierà la chat). Lo stesso nome va nel pannello Processi e
  nella sveglia.
- Freschezza: all'avvio e alla fine di un comando il registro SHALL mandare
  `background:changed {topicId, sessionKey}` come per i task della CLI
  (BGVIS-06), non aspettare il poll dei 15 s.
- Riavvio: un comando riadottato al boot (vivo, stesso `lstart`) resta nella
  striscia; uno trovato morto si chiude al boot e non compare.
- Riga: `live-command-row` con `data-process-id`, il nome, l'ultima riga che
  stampa e, se una sveglia è dovuta, l'icona lucide `AlarmClock`
  (`live-work-wakes`, etichetta i18n `chat.background.wakes`: «Quando questo
  comando finisce, la chat si sveglia e va avanti da sola»), dal campo `wakes`
  di `GET /api/topics/:id/live-work`: un segno dentro l'etichetta della riga,
  non un tasto. Un clic sulla riga apre sotto la riga il log dal vivo del
  processo, la stessa coda della card che l'ha lanciato (SUBSTRIP-02); un
  secondo clic lo chiude.
- Stop: lo Stop del composer ferma il lavoro della CLI, non i comandi (vivono
  fuori dalla CLI apposta). Una chat con soli comandi NON SHALL entrare
  nell'insieme per sessione del composer (`composerStopsWork`,
  `client/src/state/backgroundWork.ts`): lì lo Stop rispondeva «niente da
  fermare». Lo Stop di un comando è **Ferma** sulla sua riga (`live-work-stop`,
  `POST /api/scripts/:id/stop`).
- Sveglia: la risposta alla sveglia SHALL portare in cima un banner `woken` con
  `source: "command"`, il nome del comando, il suo `exitCode` (null = nessuno
  registrato, detto «sconosciuto», mai un successo) e la sua ultima riga di
  output come `text`, come fa la fine di un Monitor. Il banner viaggia anche su
  `stream:start`. Non cambia chi rimanda un turno tagliato da un'interruzione:
  `outageCutNotResent` ignora il banner di un comando.

#### Scenario: il registro nomina il comando, lo spinge, e lo toglie
- **GIVEN** un comando lanciato dalla route di `run_command` con una
  `description`
- **THEN** `commandBackgroundWork` lo nomina `{type: "command", description,
  processId, wakes: true, startedAt}` ed è partito un `background:changed`
- **AND** `withBackgroundWork` senza turni dà una riga `background` con quel task
  e `lastSignalAt: 0`; con un turno aperto, UNA riga di turno che lo porta in
  `background`
- **WHEN** il comando esce
- **THEN** non è più nominato ed è partito un secondo `background:changed`

#### Scenario: dopo un riavvio resta solo chi è vivo
- **GIVEN** uno `scripts.json` con un comando vivo (stesso `lstart`) e uno morto
- **WHEN** il registro si carica in un processo nuovo
- **THEN** nomina solo quello vivo

#### Scenario: una chat vera, dal turno alla sveglia
- **GIVEN** una chat in una finestra di progetto su una CLI finta
  (`helpers/fake-claude-command.ts`) un cui turno resta aperto e chiama
  `run_command` subito dopo un poll di stato
- **THEN** entro 5 s, con lo Stop del turno visibile, la striscia ha la riga
  del comando con «sveglia la chat», e nessuna `background-work-line`
- **WHEN** il turno finisce
- **THEN** la riga resta, con il suo Ferma, e il composer non offre Stop
- **WHEN** si clicca la riga
- **THEN** il log del processo si apre agganciato sopra la striscia
- **WHEN** il comando esce
- **THEN** la riga sparisce e la risposta alla sveglia ha un banner `source:
  "command"` con il nome, `exit 0` e l'ultima riga di output

### Requirement: BGVIS-08 — Un server lanciato dalla chat si vede come server, non come lavoro che la chat aspetta

Un comando lanciato con `run_command` che NON sveglia la chat (`wake: false`) e
il cui albero di processi ascolta su almeno una porta TCP SHALL essere un
**server** della chat: non lavoro in background che la chat aspetta. Un comando
che sveglia la chat resta lavoro atteso (BGVIS-07) anche se ascolta su una
porta; uno che non ascolta su niente pure.

Il caso da cui nasce (01/10, Attilio su una chat viva: «questa sessione ha la
chat in attesa di un lavoro in background ma invece dovrebbe essere un processo
Topics e si dovrebbe vedere che il server è attivo»): l'agente aveva lanciato
`python3 -m http.server 8777 --bind 127.0.0.1` con `run_command` senza sveglia;
la chat diceva «In attesa di 1 lavoro in background» con l'anello grigio sulla
tab per tutta la vita del server, e `GET /api/processes?topicId=` di quella
chat rispondeva `[]` mentre la chat nominava il processo.

- Riconoscimento, misurato e non indovinato dal testo del comando: le porte in
  ascolto dell'albero del processo (`lsof`, `server/lib/command-services.ts`),
  guardate da un timer che gira solo mentre c'è un comando senza sveglia in
  corsa (2 s all'inizio, raddoppio fino a 30 s finché niente cambia, di nuovo
  2 s a ogni avvio). Finché un comando senza porta ha meno di 2 minuti, il
  raddoppio SHALL fermarsi a 5 s: un server che compila a lungo si vede entro
  5 s dal momento in cui apre la porta. La route di stato NON SHALL lanciare `lsof`.
- Un server NON SHALL comparire fra i `tasks` di `/api/topics/streaming`: niente
  riga `background-work-line`, niente glifo `background` su riga, tab e
  progetto, niente riga fra gli agenti attivi, e lo Stop del composer non lo
  riguarda. La risposta SHALL portare a parte `services: [{topicId, sessionKey,
  services}]` (`TopicServices`, `shared/background-work.ts`).
- In chat un server è una riga della striscia sotto la chat (`live-command-row`,
  SUBSTRIP-01), non un banner: il nome, l'indirizzo (`live-work-address`),
  **Apri** (`live-work-open`, una tab del browser di Topics sull'indirizzo,
  attraverso `openLink` come ogni link della chat) e **Ferma** (`live-work-stop`,
  `POST /api/scripts/:id/stop`); un clic sulla riga apre il suo log. La riga
  `running-service-row` nel `Footer` del trascritto non c'è più: dal 07/10
  ripeteva quella della striscia.
- Dal vivo: un avvio, una fine e una porta che compare o sparisce SHALL mandare
  `background:changed`, come per BGVIS-06/07.
- Fine: per `SERVICE_END_SHOWN_MS` (8 s) dopo l'uscita il server resta fra i
  `services` con `ended: {at, exitCode, stopped}`; la riga della striscia se ne
  va con il processo, e come è finito lo dice il suo log.
- Un server che sta finendo (fermato, o col processo morto e la riga non ancora
  chiusa: uno riadottato dopo un riavvio si chiude al controllo del pid ogni
  3 s) SHALL tenere i suoi indirizzi anche se il timer non vede più la porta:
  non torna fra i `tasks` e la sua fine resta detta con `ended`.
- `GET /api/processes?topicId=` SHALL elencare, prima dei sotto-agenti, i
  processi `run_command` di quella chat (in corsa e recenti), con le porte.

#### Scenario: il registro distingue un server da un comando atteso
- **GIVEN** un comando senza sveglia che avvia un vero server HTTP su una porta
  libera, e uno identico con la sveglia
- **WHEN** il timer vede la porta del primo
- **THEN** il primo è fra i `services` della chat con `listen: [{host:
  "127.0.0.1", port}]` e non fra i `tasks`; il secondo resta fra i `tasks`
- **AND** `GET /api/processes` della chat lo elenca `running` con la porta
- **WHEN** lo si ferma
- **THEN** è fra i `services` con `ended.stopped` e senza exit code
- **AND** il server non risponde più sulla sua porta prima che il test finisca

#### Scenario: un server che sta finendo non torna lavoro atteso
- **GIVEN** il timer conosce le porte di tre server
- **WHEN** un passaggio non vede più nessuna porta, e del primo il processo è
  morto, il secondo è stato fermato, il terzo è vivo
- **THEN** il primo e il secondo tengono i loro indirizzi e il terzo li perde
- **AND** chiusa la riga del primo, i `services` dicono come è finito

#### Scenario: una chat vera avvia un server
- **GIVEN** una chat in una finestra di progetto su una CLI finta
  (`helpers/fake-claude-service.ts`) che lancia con `run_command` senza sveglia
  un vero server HTTP su una porta libera
- **THEN** la striscia ha UNA riga col nome e `127.0.0.1:<porta>`, senza
  «sveglia la chat», nessuna `background-work-line`, nessun glifo `background`
  sulla tab e nessuno Stop nel composer
- **AND** `GET /api/processes?topicId=` lo elenca `running` con la porta
- **WHEN** si clicca Apri
- **THEN** parte una `browser:open-tab` su `http://127.0.0.1:<porta>/` per quella chat
- **WHEN** si clicca la riga
- **THEN** il log del processo si apre agganciato sopra la striscia
- **WHEN** si clicca Ferma
- **THEN** il server non risponde più e la riga sparisce

#### Scenario: con la sveglia resta lavoro atteso
- **GIVEN** la stessa CLI finta che lancia lo stesso server CON la sveglia
- **WHEN** il server risponde sulla sua porta
- **THEN** la sua riga della striscia ha «sveglia la chat»

#### Scenario: un server che altri dispositivi possono aprire lo dice
- **GIVEN** un server della chat che ascolta su tutte le interfacce
  (`0.0.0.0:8777`) o su un indirizzo che non è il loopback (24/10: il server
  della chat finance, senza nessun avviso)
- **THEN** la sua riga della striscia porta «visibile in LAN» (`live-work-lan`)
  accanto all'indirizzo, e il segno del server sulla riga della sidebar è ambra
  e lo dice nel titolo
- **AND** un server su `127.0.0.1`, `[::1]` o un indirizzo link-local
  (`fe80::/10`, che `lsof` su macOS scrive `[fe80:1::1]` per il loopback), o su
  l'indirizzo jolly legato al dispositivo di loopback (`*%lo` di `ss`), NON
  porta né il badge né il segno ambra
- **AND** un processo che ascolta sulla stessa porta su `127.0.0.1` e sul suo
  indirizzo LAN porta il badge, qualunque riga di `lsof` o `ss` venga prima, e
  il titolo del segno nomina solo gli indirizzi aperti, anche quando non sono i primi
- **AND** `run_command`, `run_script` e il prompt di sistema (che copre la shell
  in background della CLI) chiedono di legare un server a `127.0.0.1`
  (`--host 127.0.0.1`, con npm `npm run dev -- --host 127.0.0.1`), non a
  `0.0.0.0`, salvo che la persona voglia aprirlo da altri dispositivi
- **AND** `run_script` non passa flag: per uno script che apre il server su
  tutte le interfacce (`vite --host`) la sua descrizione e il prompt dicono di
  avviarlo con `run_command` (su Windows con un comando di shell) come
  `npm run <script> -- --host 127.0.0.1`

### Requirement: BGVIS-09 — Un server avviato con `Bash` in background è un server della chat

Un `Bash` con `run_in_background` lanciato dall'agente di una chat, il cui
albero di processi ascolta su almeno una porta TCP, SHALL essere un **server**
della chat come quelli di BGVIS-08: fuori dalla mappa dei compiti dello stato
di attenzione, quindi non tiene la chat `working` («in corso»), e fra i suoi
`services`, quindi la riga della sidebar porta `row-server-sign` e la chat la
riga `running-service-row`. Un `Bash` in background che non ascolta su niente
(una build, una suite di test) SHALL restare lavoro che la chat aspetta.

Il caso da cui nasce: #236 ha tenuto a parte solo il server, ma un dev server
avviato con `bun run dev` in background, il modo più comune con cui un agente
Claude Code lo avvia, restava un compito della CLI, e la chat restava «in corso»
per tutta la vita del server.

- Il legame, misurato e non indovinato: l'id con cui la CLI risponde al `Bash`
  (`Command running in background with ID: <id>`), che fa da chiave alla riga
  `source: 'shell'` del registro, è lo stesso `backgroundTaskId` dell'hook e lo
  stesso `task_id` di `background_tasks_changed`, cioè la chiave della mappa dei
  compiti (`tests/fixtures/claude-cli-2.1.282-background-work.ndjson`). Il pid
  della shell si trova fra i discendenti della CLI con il comando nella sua riga
  di `ps`: la CLI la avvia come `zsh -c … eval '<comando>' …` e il server è suo
  figlio (misurato su Claude Code il 05/10).
- La shell SHALL essere cercata subito alla registrazione, su una tabella dei
  processi fresca, e non solo al giro del rilevatore (fino a 32 s). Le porte le
  guarda il timer di BGVIS-08: nessun polling nuovo.
- Lo stato di attenzione SHALL tenere fuori quel compito chiunque scriva la
  mappa (lo snapshot della CLI, un hook anche in ritardo, la fine del turno:
  `isServerTask` in `server/attention/store.ts`), e la sua uscita dalla mappa
  NON SHALL armare l'attesa di T7: nessun report e nessuna sveglia ne seguono.
- Fine: se l'albero smette di ascoltare con la shell ancora viva, il compito
  torna nella mappa. Se la shell esce, la sua riga SHALL chiudersi quando la CLI
  cambia la lista dei suoi compiti, non al giro del rilevatore, con
  `background:changed`: il segno sparisce. Fermata dal pannello, dalla riga del
  server o con `KillShell`, la fine si legge `ended.stopped`.

#### Scenario: il registro e lo stato di attenzione vedono il server di una shell in background
- **GIVEN** una chat la cui mappa dei compiti ha il `bash` della sua shell in
  background, registrata e figlia della CLI, che avvia un vero server HTTP
- **WHEN** il timer vede la porta
- **THEN** la shell è fra i `services` della chat con `listen: [{host:
  "127.0.0.1", port}]`
- **AND** la mappa, riscritta dallo stesso snapshot della CLI, non ha più quel
  compito e la chat non è `working`
- **WHEN** il server esce e la CLI lo toglie dalla sua lista
- **THEN** la riga della shell è chiusa subito e i `services` dicono che è finito

#### Scenario: nessuno scrittore riporta il server fra i compiti
- **GIVEN** un compito che `isServerTask` dice server
- **WHEN** arriva in uno snapshot, in un `PostToolUse` in ritardo o con la fine
  del turno
- **THEN** la mappa non lo ha, la chat non è `working` e nessuna attesa di T7 è
  armata; un `bash` che non è server resta e la chat è `working`

#### Scenario: una chat vera avvia un dev server con Bash in background
- **GIVEN** due chat su una CLI finta che lancia `Bash` in background come
  Claude Code (`helpers/fake-claude-bash-server.ts`): una avvia un vero server
  HTTP, l'altra un lavoro che non ascolta
- **THEN** la riga della prima ha `row-server-sign` con il suo indirizzo e
  nessun `[data-loader-state="working"]`
- **AND** la riga della seconda ha `[data-loader-state="working"]` e nessun segno
- **WHEN** il server esce
- **THEN** il segno sparisce

### Requirement: BGVIS-10 — Una chat senza turno aperto dice cosa aspetta, e scrive solo quando scrive

La tab e la riga della sidebar di una chat il cui turno è chiuso e che aspetta
lavoro SHALL dire che aspetta, e cosa: `data-waiting-on` sul glifo vale
`subagent` (un figlio di `spawn_agent`), `process` (un `run_command` che la
sveglierà), `card` (una card della board, compito `card-wait`), `mail` (una
risposta per mail, compito `mail`), `scheduled` (una sveglia programmata,
compito `scheduled`), `job` (un compito della CLI: un Agent, un Bash, un
Monitor) o `resuming` (un report la sta già svegliando), in quest'ordine.

Tre stati di lavoro, uno per significato, su OGNI superficie
(`client/src/components/Layout/loaderState.ts`, `lib/statusVisual.ts`):

- **lavora** (`data-loader-state="working"`, blu): qualcosa produce adesso, col
  movimento dell'azione;
- **aspetta** (`data-loader-state="pending"`, indaco, movimento lento `sync`,
  icona statica `Hourglass`): aspetta qualcosa che NON è la persona, il tempo
  passa da solo;
- **serve te** (`data-loader-state="waiting"`, ambra ferma): tocca alla persona.

Sulle superfici della tabella unica (LAYOUT-51: riga, tab, tessera, card, fondo della chat) **aspetta** SHALL essere la
clessidra grigia ferma e **serve te** la campanella; un comando della chat ancora in corso è **lavora**.

La chat col turno chiuso che aspetta il suo lavoro SHALL avere il segno
**aspetta**; il lavoro dei FIGLI SHALL essere **lavora** sulle loro righe (dal
20/12 sostituisce la regola del 23/11 «il lavoro che gira è lavoro», per cui una
chat che aspettava un sottoagente si leggeva identica a una che scrive). Un
turno APERTO il cui strumento in corso è un'attesa (`classifyToolAction` →
`wait`: `wait_for_process`, `wait_for_agent`…) SHALL avere anche lui
**aspetta**. Precedenza, su una riga e nei roll-up: serve te > lavora > aspetta
(se un figlio lavora, il progetto lavora). Il tooltip dice cosa aspetta, quanti
agenti, e che la chat è libera. A lavoro finito non resta niente, né sulla tab
né sulla riga.

I figli di `spawn_agent` sono righe di `subagents` che né lo snapshot della CLI né
il registro dei processi conoscono: lo stato di attenzione li SHALL avere come UN
compito `subagent` della mappa (`withSubagentTask`; `wake` quando resta solo un
risultato da consegnare), riscritto a ogni cambio (un figlio nato, un suo turno
aperto o chiuso, un risultato aggiunto o consegnato, il suo stato:
`observeSubagentWaitChanged`) e non solo alla fine del turno del genitore. Il
compito è nella mappa e non ha una riga sua nel testo: i figli stanno già nella
striscia sotto la chat, e lo Stop del compositore non gli si applica.

- Un riavvio non li uccide: un figlio ancora in corso o con un risultato dovuto
  resta nella mappa (`subagentOwed`); uno finito a server spento esce senza il
  rosso «il processo è finito con N compiti in volo».
- La cartella di progetto continua a contare la chat come «con lavoro dentro»
  (ATTN-12): questa clausola riguarda tab e riga.
- La riga della sidebar SHALL dirlo nel nome e nel suggerimento del suo segno di lavoro («Al lavoro · 1 sottoagente al
  lavoro»): una riga senza niente da chiedere e senza novità ha una riga di testo sola (LAYOUT-47).
- Un figlio finito SHALL essere detto UNA volta: quando la sua card di esito è
  già nella trascrizione (`subagent-result-card`, che dice come è finito:
  «fermato prima di finire», «completato»), la striscia sotto la chat NON SHALL
  avere la sua riga «finito» (`useSubagentResultIds`). Finché la card non c'è la
  riga resta; un figlio vivo la tiene sempre.

#### Scenario: la tab dice cosa aspetta e si ferma quando tutto è finito
- **GIVEN** una chat il cui turno ha lasciato un Bash in background, e un figlio
  di `spawn_agent` vivo
- **THEN** tab e riga hanno `data-waiting-on="job"`, poi `"subagent"` col figlio,
  con `data-loader-state="pending"`
- **WHEN** un messaggio apre un turno
- **THEN** il glifo è quello di chi scrive (`working`), senza `data-waiting-on`
- **WHEN** il turno chiude, il lavoro riporta e il figlio è fermato
- **THEN** né la tab né la riga hanno `data-waiting-on` né `data-loader-state`
  (`tests/e2e/tab-waiting-on-work.spec.ts`)

#### Scenario: tre stati fianco a fianco, e la board coi suoi tre numeri
- **GIVEN** una chat che scrive, una col turno chiuso che aspetta un sottoagente,
  una ferma su una domanda, e una board con card in review, al lavoro e in attesa
  dei controlli
- **THEN** le tre righe hanno `data-loader-state` `working`, `pending`, `waiting`
- **AND** la tab Board mostra tre numeri senza zeri: serve te (`CircleAlert`
  ambra), lavora (loader `working`), aspetta (loader `pending`), e nessun loader
  generico unico; la striscia dei sottoagenti disegna un figlio che aspetta il
  proprio lavoro col loader `pending`, non con un orologio grigio
  (`tests/e2e/loader-states.spec.ts`)

### Requirement: CHAT-NTOOL-04 — Il `bash` nativo manda la coda del suo output mentre gira

Il runtime nativo SHALL rendere visibile l'output di un `bash` mentre il comando
gira, attraverso il canale che gli altri provider usano già:
`handler.onToolUpdate(toolCallId, partialResult)`, che `chat.ts:2765` trasmette
come `stream:tool_update`.

- `ToolContext` (`server/providers/native/tools.ts:38`) SHALL avere un campo
  opzionale `onOutput?: (tail: string) => void`. Assente = comportamento di oggi.
- Il caso `bash` (`tools.ts:565`) SHALL passarlo a `runCommand`. `grep`
  (`tools.ts:585`) e l'altro chiamante (`tools.ts:593`) NON SHALL passarlo.
- `agent-loop.ts:884` SHALL costruire il contesto della singola chiamata con
  `onOutput: (s) => handler.onToolUpdate?.(t.id!, s)`.
- Ogni chiamata SHALL portare la coda **intera** corrente, non il pezzo nuovo:
  il client sostituisce `result` (`useChat.ts:1210`), e con la sostituzione
  applicare tutti i frame o solo l'ultimo lascia lo stesso stato.
- La coda SHALL venire da un buffer suo, degli ultimi 16 KB, e NON da `out`:
  `out` smette di crescere a `MAX_OUTPUT_CHARS * 2` (`tools.ts:285`), e una coda
  ritagliata da lì resterebbe ferma a metà su un comando verboso. Quando il
  buffer taglia la testa, la coda SHALL cominciare dopo il primo `\n`, mai a
  metà riga. Una sola riga più lunga del buffer (una barra `\r`, un JSON su
  una riga) non ha un inizio dove tagliare, nemmeno quando il suo `\n` la
  chiude: resta com'è, dal primo carattere intero, e una coda vuota non segue
  mai una non vuota. I 16 KB sono byte, non caratteri.
- Le chiamate SHALL essere al massimo una ogni 250 ms, con un'ultima chiamata
  in coda per l'output arrivato dentro la finestra. Alla chiusura del comando
  (`chiudi`, `tools.ts:298`) la chiamata in coda SHALL essere annullata: l'esito
  viaggia su `onToolResult`, e nessun parziale SHALL arrivare dopo.
- Un `onOutput` che lancia SHALL essere ignorato: l'esito del tool NON SHALL
  cambiare.

#### Scenario: un comando lento si vede mentre gira
- **GIVEN** `executeTool('bash', { command: 'for i in 1 2 3; do echo L$i; sleep 0.4; done' }, { workspace, onOutput })`
- **WHEN** il comando gira
- **THEN** `onOutput` è chiamato almeno due volte prima che la promessa si risolva
- **AND** una chiamata intermedia contiene `L1` e non `L3`
- **AND** il `content` finale è identico a quello di una chiamata senza `onOutput`

#### Scenario: un comando verboso non congela la coda
- **GIVEN** `bash` con `seq 1 20000; sleep 1` (circa 109 KB, oltre il tetto di `out`)
- **WHEN** arriva una chiamata durante lo `sleep`
- **THEN** la coda termina con `20000`
- **AND** è lunga al massimo 16 KB e comincia a inizio riga

#### Scenario: un output non ASCII resta nei 16 KB
- **GIVEN** `bash` che stampa 3000 righe `✓ passes test number N ██████` e poi `sleep 1`
- **WHEN** arriva una chiamata durante lo `sleep`
- **THEN** la coda è lunga al massimo 16 KB in byte, termina con la riga 3000 e comincia a inizio riga

#### Scenario: una riga più lunga del buffer, poi silenzio
- **GIVEN** `bash` che stampa una barra `\r` di circa 40 KB, chiusa dal suo `\n`, e poi `sleep 1`
- **WHEN** arrivano le chiamate
- **THEN** nessuna porta una coda vuota
- **AND** l'ultima termina con l'ultimo ridisegno della barra

#### Scenario: niente dopo l'esito
- **GIVEN** un `bash` che stampa di continuo per 1 s e poi esce
- **WHEN** la promessa si è risolta e passano altri 500 ms
- **THEN** il numero di chiamate a `onOutput` non è cambiato
- **AND** le chiamate totali sono al massimo 5

#### Scenario: un callback rotto non rompe il tool
- **GIVEN** un `onOutput` che lancia a ogni chiamata
- **WHEN** gira `echo ok`
- **THEN** il tool risponde `ok`, senza errore

### Requirement: CHAT-NTOOL-05 — Una chiamata nativa in coda non si mostra «in esecuzione»

Il runtime nativo annuncia una chiamata quando il modello comincia a scriverla
(`content_block_start`) ed esegue le chiamate di un giro una dopo l'altra
(`agent-loop.ts`). Fra l'annuncio e l'esecuzione la chiamata NON gira.

- Per un provider che dichiara `tool-phases`, l'annuncio (`onToolStart`) SHALL
  avere `status: 'pending'` e NESSUN `startedAt`. I provider senza
  `tool-phases` restano come oggi: `running` con `startedAt` all'annuncio.
- Su `onToolExecStart` la route SHALL scrivere `status: 'running'` e
  `startedAt = Date.now()` sulla riga salvata e sulla timeline dei blocchi, e
  mandarli come `stream:tool_call` (upsert per id) su WS e come delta
  `tool_calls` su SSE, con `status` e `startedAt`.
- La durata salvata (`endedAt - startedAt`) SHALL coprire solo l'esecuzione.
- Il client SHALL leggere `pending` come «non partita»: nessuna rotella, nessun
  cronometro, nessuna apertura automatica del corpo, e al loro posto una
  scritta (`data-testid="tool-queued"`) che dice «in coda» oppure, mentre il
  modello scrive ancora gli argomenti (`inputStreaming: true`), «sta scrivendo
  il comando…». Il gruppo di azioni conta le chiamate in coda fra quelle non
  concluse, ma il suo cronometro parte dalla prima chiamata davvero partita.
- Un annuncio (`stream:tool_call` su WS, delta `tool_calls` su SSE) SHALL
  fondersi sulla riga per id senza farla tornare indietro
  (`withToolAnnouncement`): una riga `waiting_for_input`,
  `awaiting_permission`, `success` o `error` SHALL tenere il suo stato, e una
  riga `running` non SHALL tornare `pending`; gli altri campi (argomenti,
  `startedAt`, `inputStreaming`) si prendono. Il runtime nativo fa partire la
  chiamata e pone la domanda nello stesso istante: l'annuncio `running` viaggia
  sull'SSE del mittente, il form su WS, senza ordine fra i due canali.
- Su `onUserInputRequired` la route SHALL mandare, oltre al frame WS
  `stream:tool_user_input_required`, anche il delta SSE `tool_calls` della riga
  con `status: 'waiting_for_input'` e `userInputSchema`, così il mittente riceve
  la domanda in ordine con la riga (WebKit può trattenere un blocco dell'SSE
  fino al byte dopo, e il frame WS arriva prima che la riga esista). Un annuncio
  `waiting_for_input` NON SHALL riaprire una riga che ha già `userResponse` o è
  chiusa.
- La copia SSE della domanda non basta: è l'ultimo byte prima che il turno si
  fermi, e WebKit la trattiene (misurato il 04/10: 18 corse su 20). Un frame WS
  `stream:tool_user_input_required` o `stream:tool_permission_required` che
  arriva quando la riga non esiste ancora nella finestra SHALL essere tenuto da
  parte (per sessione e id, `heldToolFacts.ts`) e applicato quando la riga
  nasce, in qualunque ordine arrivino gli annunci SSE; si scarta a fine turno.
- Il frame che CHIUDE quel pannello può arrivare anch'esso prima della riga:
  chi risponde o decide da un'altra finestra lo fa mentre l'SSE del mittente è
  ancora trattenuto. Ogni frame per una riga non ancora nata che ha già un fatto
  tenuto da parte (`stream:tool_update` con la risposta,
  `stream:tool_permission_resolved`, l'output dal vivo, il risultato) SHALL
  accodarsi a quel fatto, così la riga nasce con la storia intera e non sul
  pannello già chiuso. Una domanda o un permesso NON SHALL riaprire una riga già
  chiusa, né una domanda una riga che ha già `userResponse`; una decisione su
  una riga chiusa ne scrive l'esito e lascia lo stato.

#### Scenario: la seconda chiamata di un giro aspetta la prima
- **GIVEN** un turno nativo il cui giro chiede `sleep 5; echo first` e poi `echo second`
- **WHEN** la prima shell dorme
- **THEN** la seconda riga ha `data-status="pending"`, la scritta «in coda» e nessun `tool-elapsed`
- **AND** nella finestra da cui si è scritto la seconda riga non si mostra partita prima che la prima sia finita
- **AND** a turno finito, nella storia salvata, `startedAt` della seconda è ≥ `endedAt` della prima
- **AND** la durata salvata della seconda è sotto i 3 s

#### Scenario: una domanda in coda dietro una shell tiene il form nella finestra da cui si è scritto
- **GIVEN** un turno nativo il cui giro chiede `sleep 2; echo first` e poi `ask_user_question`
- **WHEN** la shell finisce e la domanda parte
- **THEN** nella finestra da cui si è scritto la riga della domanda resta `data-status="waiting_for_input"` per almeno 3 s, con il form, senza `tool-elapsed`, e il composer dice «Rispondi alla domanda…»
- **AND** la risposta data da quella finestra fa finire il turno

#### Scenario: la domanda arriva alla finestra prima della sua riga
- **GIVEN** lo stesso turno, con l'SSE del mittente trattenuto finché la domanda non è arrivata su WS e senza la copia SSE della domanda (l'ordine dei giri rossi del 04/10)
- **WHEN** la riga nasce dopo il frame WS e passa da `pending` a `running`
- **THEN** la riga della domanda è `data-status="waiting_for_input"` con il form, senza `tool-elapsed`
- **AND** la risposta data da quella finestra fa finire il turno

#### Scenario: la domanda risposta da un'altra finestra prima che la riga arrivi al mittente
- **GIVEN** lo stesso turno, con l'SSE del mittente trattenuto finché la risposta data da un'altra finestra non è arrivata su WS, e il risultato della domanda trattenuto ancora qualche secondo
- **WHEN** la riga nasce nel mittente dopo il frame WS della risposta
- **THEN** la riga della domanda è `data-status="running"` senza form, e non passa mai da `waiting_for_input`
- **AND** diventa `success` quando arriva il risultato

#### Scenario: un provider senza fasi resta com'era
- **GIVEN** un provider che non dichiara `tool-phases`
- **WHEN** annuncia una chiamata
- **THEN** la riga nasce `running` con `startedAt`

### Requirement: CHAT-NTOOL-06 — Il comando si vede mentre il modello lo scrive

Mentre arrivano i frammenti `input_json_delta` di una chiamata, il runtime
nativo SHALL anticipare il suo argomento principale (`file_path`, `path`,
`command`, `url`, …) con `onToolArgsUpdate(id, { [chiave]: valore }, { partial: true })`,
al massimo una volta ogni `PARTIAL_ARGS_EMIT_MS` (50 ms, di più su un argomento lungo: CHAT-TOOL-17) e solo quando il
valore è cambiato. Il valore SHALL valere anche se non è ancora chiuso,
tagliato all'ultimo carattere intero: un escape a metà (`\`, `\u12`) non si
mostra finché non arriva il resto.

- `extractPrimaryToolArg` SHALL vivere in un modulo condiviso
  (`server/providers/partial-tool-input.ts`), lo stesso che usa il percorso
  della CLI; per la CLI resta il contratto di oggi (solo valori chiusi).
- Un aggiornamento parziale SHALL segnare la riga con `inputStreaming: true` e
  NON SHALL scrivere sul DB a ogni frammento (resta nella timeline in memoria,
  che il turno salva da sé); gli argomenti completi a `content_block_stop`
  SHALL sostituirlo e riportare `inputStreaming: false`.

#### Scenario: un heredoc lungo si vede prima della fine
- **GIVEN** un turno nativo il cui modello impiega 10 s a scrivere un `bash` con un heredoc di 40 righe
- **WHEN** sono passati al massimo 4 s dalla comparsa della riga
- **THEN** la riga contiene già `cat > /dev/null`, ha `data-status="pending"` e la scritta «sta scrivendo il comando…»
- **AND** il modello non ha ancora finito di scrivere la chiamata

#### Scenario: il parser parziale
- **GIVEN** il buffer `{"command":"echo \u00`
- **WHEN** lo si legge con `open: true`
- **THEN** il valore è `echo ` e non contiene `\`
- **AND** senza `open` lo stesso buffer non dà niente

### Requirement: CHAT-NTOOL-07 — Il `bash` nativo rispetta il `timeout` chiesto, fino a 10 minuti

Lo schema del `bash` nativo SHALL avere un parametro `timeout` (millisecondi),
con lo stesso contratto del Bash di Claude Code: default 120 000, massimo
600 000 (`MAX_BASH_TIMEOUT_MS`, in una costante sola con il perché). La
descrizione del tool SHALL dire il default e il massimo. Un valore oltre il
massimo SHALL essere limitato al massimo; un valore assente o non valido SHALL
dare il default (`ctx.bashTimeoutMs` se c'è). Il messaggio di uccisione SHALL
dire come andare oltre: un `timeout` più alto fino al massimo, oppure
`run_command` e poi `wait_for_process`.

#### Scenario: un timeout chiesto oltre il default regge
- **GIVEN** un `bash` con `timeout` più lungo del default del contesto
- **WHEN** il comando dura più del default
- **THEN** finisce con exit 0 e il suo output, senza `[comando ucciso`

#### Scenario: un timeout oltre il massimo viene limitato
- **GIVEN** `timeout: 900000`
- **WHEN** si risolve il tetto
- **THEN** vale 600 000; con `timeout: 230000` vale 230 000; senza, il default

#### Scenario: l'uccisione dice come andare oltre
- **GIVEN** un `bash` che supera il suo tetto
- **WHEN** viene ucciso
- **THEN** il risultato contiene `[comando ucciso dopo`, `timeout` e `run_command`

### Requirement: CHAT-NTOOL-08 — Il `bash` nativo rifiuta pkill/pgrep/killall con opzioni dopo il pattern

Il `bash` nativo SHALL rifiutare, a ogni livello di permessi, un `pkill`,
`pgrep` o `killall` con opzioni dopo il pattern (`pkill -f foo -P 1`), perché
quelle forme colpiscono processi altrui. La forma con le opzioni prima
(`pkill -P 1 -f foo`) SHALL restare ammessa.

#### Scenario: opzioni dopo il pattern
- **GIVEN** il comando `pkill -f foo -P 1`
- **WHEN** `decide("bash", …)` lo valuta
- **THEN** è rifiutato

#### Scenario: opzioni prima del pattern
- **GIVEN** il comando `pkill -P 1 -f foo`
- **WHEN** `decide("bash", …)` lo valuta
- **THEN** è ammesso

### Requirement: CHAT-NTOOL-09 — Il `bash` nativo non manda segnali a processi che non sono dell'agente

Il `bash` nativo SHALL controllare i bersagli di `kill` (builtin e `/bin/kill`,
anche via `xargs` o `$(...)`), `pkill` e `killall` nel momento in cui il
segnale parte, quando i pid sono noti. Un bersaglio SHALL essere ammesso solo
se discende dalla shell del comando o dal processo che manda il segnale (senza
tetto: uno script staccato ferma i propri figli anche quando la shell è uscita;
non vale per la guardia che ha preso il posto della shell con `exec`, né se quel
processo è il server o lo ospita, come `systemd --user`), se lo ha lasciato acceso
la chat (CHAT-NTOOL-11) o se la sua cwd sta nel
workspace (al più 20 pid così, regola spenta se il workspace è `/` o HOME).
`command kill`, `builtin kill`, `unset -f kill` e `bash -c` figli SHALL passare
dallo stesso controllo (builtin disabilitato, funzione readonly, BASH_ENV). Con anche un solo
bersaglio estraneo il comando SHALL fallire senza mandare alcun segnale, con un
messaggio che dice come fare (pid preciso, `lsof` con `-a` fra ogni filtro).

Un bersaglio in più SHALL essere ammesso, per il SOLO TERM: l'orfano lasciato da
un test di Topics, se valgono TUTTE: il padre è 1; è dello stesso utente; il
programma o lo script che esegue (non un altro argomento), a percorso
normalizzato, sta sotto `/tmp/topics-tt-*` (`/private/tmp` equivale); quella
cartella non esiste più oppure nessun processo di test vivo la usa. Il preload
dei test SHALL lasciare il suo pid in `.owner-pid`; una cartella senza quel
segno conta come usata finché un `bun test` è vivo. Il rifiuto SHALL dire quale
condizione è mancata. Ogni altro segnale verso un processo non dell'agente resta
rifiutato.

#### Scenario: la lista dell'incidente dell'11/12
- **GIVEN** otto processi estranei e il comando `P=$(…); kill $P` coi loro pid
- **WHEN** il `bash` nativo lo esegue
- **THEN** fallisce con `topics signal guard: refused` e gli otto processi sono vivi

#### Scenario: le scappatoie della shell
- **GIVEN** un processo estraneo e `command kill`, `builtin kill`, `unset -f kill; kill` o `bash -c 'builtin kill'` col suo pid
- **WHEN** il `bash` nativo lo esegue
- **THEN** fallisce e il processo è vivo

#### Scenario: pkill sui processi propri nel workspace
- **GIVEN** cinque processi con cwd nel workspace
- **WHEN** il `bash` nativo esegue `pkill -f` che li prende tutti
- **THEN** riesce e i cinque sono terminati

#### Scenario: il figlio dell'agente
- **GIVEN** `sleep 300 & kill $!`
- **WHEN** il `bash` nativo lo esegue
- **THEN** il figlio termina e il comando riesce

#### Scenario: uno script staccato ferma il proprio figlio
- **GIVEN** uno script lanciato con `(nohup bash s.sh &)`, il cui padre è uscito, fuori dal workspace
- **WHEN** lo script esegue `kill` sul figlio che ha acceso, e poi su un processo estraneo
- **THEN** il figlio termina, il secondo `kill` fallisce con `refused` e l'estraneo è vivo

#### Scenario: la guardia al posto della shell
- **GIVEN** un processo estraneo
- **WHEN** il `bash` nativo esegue `exec pkill` che lo prende
- **THEN** fallisce e il processo è vivo

#### Scenario: l'orfano di un test sparito
- **GIVEN** un processo col padre 1 il cui script stava in una cartella `/tmp/topics-tt-*` non più esistente
- **WHEN** il `bash` nativo esegue `kill` col suo pid
- **THEN** riesce e il processo termina

#### Scenario: l'orfano di un test non basta da solo
- **GIVEN** lo stesso orfano con `kill -9`, oppure un processo col padre vivo, oppure uno che cita `topics-tt-` solo come argomento, oppure uno la cui cartella è usata da un test vivo
- **WHEN** il `bash` nativo esegue `kill` col suo pid
- **THEN** fallisce, il processo è vivo e il messaggio dice la condizione mancata

### Requirement: CHAT-TOOL-08 — La riga di un comando in corso mostra le sue ultime 8 righe

Una riga `shell` con stato `pending` o `running`, il cui `detail` tipizzato non
ha `output`, e con `tc.result` stringa non vuota, SHALL mostrare nel corpo
aperto le **ultime 8 righe** di `tc.result`, sotto il comando. Vale per ogni
provider che manda `stream:tool_update`, quando la sua riga è `shell`: il
nativo sì, e Codex, che chiama la riga col comando stesso: `deriveToolDetail` la
tipizza `shell` (`isCommandCall`). ACP no: chiama la riga col titolo
(`acp/translate.ts`), quindi resta `unknown`.

- Il taglio SHALL stare in una funzione pura raggiungibile da `bun:test`
  (in `client/src/components/Chat/toolDetail.ts` o accanto), che restituisce le
  righe da mostrare e se ne sono state nascoste sopra.
- Una riga ridisegnata con `\r` (le barre di avanzamento, es. `curl`) SHALL
  contare come il suo ultimo ridisegno, non come un muro di testo.
- Quando le righe sono più di 8, SHALL comparire un avviso che sopra c'è altro
  output, SENZA numero: la coda nativa è già tagliata dal server e un conteggio
  sarebbe falso. Il testo passa dall'i18n (`i18n-it.ts`, `i18n-en.ts`).
- Il blocco SHALL avere `data-testid="shell-running-tail"`, distinto da
  `shell-live-output` (la shell in background, `ToolCards.tsx:96`) e da
  `tool-call-result` (l'output finale).
- Quando la riga chiude, il corpo SHALL mostrare l'output definitivo del
  `detail` come oggi; la coda sparisce. L'apertura e la chiusura del corpo
  restano quelle di CHAT-TOOL-03.

#### Scenario: venti righe, se ne vedono otto
- **GIVEN** una riga `Bash` in `running` con `detail = { type: 'shell', command }` e `result` di 20 righe `r1…r20`
- **WHEN** si risolve cosa mostrare
- **THEN** si mostrano `r13…r20`
- **AND** è segnalato che sopra c'è altro

#### Scenario: una barra di avanzamento è una riga
- **GIVEN** `result = "scarico\n 10%\r 50%\r100%\nfatto"`
- **THEN** le righe mostrate sono `scarico`, `100%`, `fatto`

#### Scenario: la coda segue il comando e lascia il posto all'esito
- **GIVEN** la chat su `:13334` e, via `page.routeWebSocket`, un `stream:tool_call` `Bash` in `running`
- **WHEN** arrivano due `stream:tool_update` con 12 e poi 20 righe
- **THEN** il corpo auto-aperto mostra in `shell-running-tail` le ultime 8 righe del primo, poi del secondo
- **AND** dopo `stream:tool_result` con `detail.output` il `shell-running-tail` non c'è più e `tool-call-result` mostra l'output definitivo

### Requirement: CHAT-TOOL-09 — La coda raggiunge anche la finestra da cui hai scritto, e non scrive mai su una riga chiusa

`stream:tool_update` SHALL entrare in `SENDER_ALSO_SEES`
(`client/src/hooks/senderAlsoSees.ts:44`). Rispetta la regola del file: scrive
uno stato fisso (sostituisce `result`), e riceverlo due volte lascia lo stesso
stato.

Nella finestra mittente l'esito arriva sull'SSE e il parziale su WS: due canali
senza ordine fra loro. Per questo `flushToolUpdates` (`useChat.ts:1210`) SHALL
scrivere `result` solo su una riga in `pending` o `running`. La parte di stato
dell'evento (`toolUpdatePatch`) resta com'è.

#### Scenario: la finestra da cui hai scritto vede la coda
- **WHEN** si chiede `senderAlsoSees('stream:tool_update')`
- **THEN** la risposta è `true`

#### Scenario: un parziale in ritardo non cancella l'esito
- **GIVEN** una riga `Bash` già in `success` con il suo `result` finale
- **WHEN** arriva un `stream:tool_update` per la stessa riga
- **THEN** `result` resta quello finale
- **AND** sulla chat di `:13334`, con la riga senza `detail` tipizzato (come arriva dall'SSE nella finestra mittente), `tool-call-result` mostra ancora l'output finale

### Requirement: CHAT-TOOL-10 — La finestra da cui hai scritto riceve lo stesso tool call delle altre

La finestra che ha mandato il messaggio legge il turno dal proprio SSE e, finché
la risposta è aperta, scarta i frame WS della sessione (`senderAlsoSees.ts`).
Il server SHALL quindi scrivere sull'SSE lo stesso `ToolCall` del frame WS:

- la voce di `delta.tool_calls` SHALL portare `status`, `startedAt` e `detail`
  oltre a `id`, `function` e `contentOffset` (annuncio e argomenti completi);
- `delta.tool_result` SHALL portare `endedAt`, e `error` e `detail` quando il
  frame WS li porta (esito del tool, tool eseguiti dalla route, chiusura dei
  tool aperti a fine turno).

Il client (`client/src/hooks/sseToolFrames.ts`) SHALL leggerli con le stesse
regole di `stream:tool_result` su WS. Una riga `shell` in `error` senza output
SHALL mostrare il testo di `error` (`tool-call-error`): prima la X rossa non
diceva il perché.

#### Scenario: il cronometro c'è anche nella finestra che scrive
- **GIVEN** una chat `claude-code` su `:13334` con la CLI finta che lancia `Bash` `sleep 30`
- **WHEN** il messaggio parte da questa finestra
- **THEN** la riga del tool mostra `tool-elapsed` entro 2 s da quando compare
- **AND** a tool chiuso, prima che la storia sia riletta, mostra `tool-duration`

#### Scenario: un turno tagliato dice perché
- **GIVEN** la stessa chat, con la CLI che muore mentre il `Bash` gira
- **WHEN** il turno si chiude e la storia non è ancora stata riletta
- **THEN** la riga è in `error` e `tool-call-error` contiene il motivo

#### Scenario: i frame SSE della route portano i tempi
- **GIVEN** un provider che annuncia un tool, ne aggiorna l'output e lo chiude con un errore
- **WHEN** la route scrive l'SSE
- **THEN** la voce `tool_calls` ha `startedAt` e `detail`, il `tool_result` ha `endedAt` ed `error`

### Requirement: CHAT-TOOL-11 — La coda viva di un comando in corso sopravvive al catch-up

L'ultimo `stream:tool_update` di ogni tool ancora in corso SHALL restare in
memoria sulla voce del turno (`ActiveStream.liveToolTails`,
`server/lib/live-tool-tail.ts`), tagliato agli ultimi 16 KB in byte come la
coda della shell nativa, MAI scritto sul DB, e SHALL sparire quando il tool ha
il suo esito. `buildStreamCatchupFrame` SHALL mettere quella coda come `result`
del tool in corso, nei blocchi e nel bucket `toolCalls` quando viaggia. La
pagina di `GET /api/history/:sessionKey` SHALL fare lo stesso sulla riga
parziale del turno in volo, con la coda della voce di QUELLA riga (anche se è
oscurata da un altro turno, `shadowed`): una finestra che si riapre (seconda
finestra, ricarica, riconnessione, rimontaggio della pane) legge la storia
DOPO il catch-up, e la copia della storia sostituiva la bolla senza coda
(misurato il 04/10: `r1..r3` nella finestra che scrive, nessuna riga in una
seconda finestra, dopo la ricarica e dopo il cambio di tab).

Il client (`mergeCatchupIntoPartial`) SHALL tenere l'output vivo che mostra già
per un tool in corso quando il catch-up lo porta senza: i blocchi del catch-up
sostituiscono quelli locali, e senza questa regola la shell tornava vuota a
ogni ricollegamento, montaggio della pane o ricarica. Un catch-up che porta una
coda vince. La stessa regola SHALL valere per la storia (`mergeFetchedHistory`)
quando la sua copia della riga in volo sostituisce quella locale.

#### Scenario: il catch-up porta la coda
- **GIVEN** un turno in volo con un `Bash` in corso e una coda di 20 KB in memoria
- **WHEN** si costruisce il frame di catch-up
- **THEN** il tool porta come `result` gli ultimi 16 KB della coda
- **AND** i tool chiusi restano senza coda e il frame resta sotto il budget di peso

#### Scenario: la coda resta a schermo dopo il catch-up
- **GIVEN** la chat su `:13334` con un `Bash` in `running` che mostra tre righe in `shell-running-tail`
- **WHEN** arriva un `stream:catchup` che porta lo stesso tool senza output
- **THEN** le tre righe restano
- **AND** un catch-up successivo con una coda nuova la mostra

#### Scenario: la coda resta riaprendo il topic sul server vero
- **GIVEN** la chat su `:13334` con un codex finto il cui `Bash` stampa `r1`, `r2`, `r3` (`item.updated`) e poi tace
- **WHEN** una seconda finestra apre il topic a comando in corso, poi si ricarica, poi la sua WebSocket cade e si riapre, poi cambia tab e torna
- **THEN** in ogni passo la riga è `running` e `shell-running-tail-line` mostra `r1`, `r2`, `r3`
- **AND** `shell-silent-status` non c'è

### Requirement: CHAT-TOOL-12 — Un tool riannunciato tiene i suoi primi orari

Un tool call già visto SHALL tenere il primo `startedAt` e il primo `endedAt`
(`server/lib/tool-call-times.ts`): nella fusione di `addToolCallToLastMessage`
(`server/utils.ts`) e nell'annuncio e nell'esito della route, dove contano gli
orari della timeline del turno e poi quelli della riga riadottata. Il replay di
una riadozione dopo un riavvio ri-emette tutti i tool: con `Date.now()` ogni
tool di prima del riavvio veniva riscritto con durata zero (21% dei tool di
topic d740f8ae il 03/10).

#### Scenario: la fusione non ritimbra
- **GIVEN** una riga con un tool `t1` che ha `startedAt` e `endedAt`
- **WHEN** lo stesso id viene riannunciato con orari nuovi
- **THEN** `startedAt` ed `endedAt` restano quelli di prima

#### Scenario: il replay della riadozione non ritimbra
- **GIVEN** una riga in volo con un tool chiuso e uno ancora in corso, ciascuno col suo `startedAt`
- **WHEN** la route riadotta il turno (`mode: "reattach"`) e il replay riannuncia e chiude entrambi
- **THEN** nella riga e nei frame i due tool hanno ancora il `startedAt` di prima, e quello già chiuso il suo `endedAt`

### Requirement: CHAT-TOOL-13 — Una shell in corso senza output dice che non ne ha ancora

Una riga `shell` in corso con `startedAt`, senza coda viva e senza output,
SHALL mostrare nel corpo `shell-silent-status`, presente dal primo istante. Da
quanto gira SHALL stare solo a destra della riga (`tool-elapsed`), non anche qui.
Sul motore nativo, che mostra l'output mentre esce e ne tiene la coda
(CHAT-TOOL-11): «Non ha ancora scritto niente». Sugli altri, che possono tenerlo
per la fine, il testo SHALL NOT affermare che il comando non ha stampato:
«L'uscita non è ancora arrivata». Una riga
che ha la coda viva (da `stream:tool_update`, dal catch-up o dalla storia,
CHAT-TOOL-11) SHALL NOT mostrare `shell-silent-status`.
Se il comando comincia con `sleep N` (secondi, o suffisso `s`/`m`/`h`) seguito
dalla fine del comando, da `;`, `&&`, `||` o da un a capo, SHALL mostrare anche
`shell-sleep-countdown`: quanto manca alla fine di quella attesa, in secondi
interi arrotondati per eccesso. Niente PTY: è una scelta di presentazione, i
comandi muti restano muti. I testi passano dall'i18n.

#### Scenario: un sleep si conta alla rovescia
- **GIVEN** la chat su `:13334` con la CLI finta che lancia `Bash` `sleep 30`
- **WHEN** il tool gira
- **THEN** la riga dice a destra da quanto gira, e sotto che l'uscita non è ancora arrivata
- **AND** il conto alla rovescia scende

#### Scenario: un comando che ha stampato non si dice muto in un'altra finestra
- **GIVEN** la chat su `:13334` con un codex finto il cui `Bash` stampa `r1`, `r2`, `r3` e poi tace
- **WHEN** una seconda finestra apre il topic a comando in corso
- **THEN** la riga mostra le tre righe e `shell-silent-status` non c'è

#### Scenario: solo uno sleep in testa conta
- **WHEN** si legge la durata di `sleep 30; echo ok`, `sleep 2m`, `make && sleep 5` e `sleepy 3`
- **THEN** valgono 30 s, 120 s, nessuna e nessuna

### Requirement: CHAT-TOOL-14 — Il chevron della riga tool è un segnale di hover e focus, senza spostamenti

Il chevron di una riga tool con corpo SHALL essere visibile solo con hover o focus
sulla riga, e sempre su touch (`coarse:`). La sua colonna da 12 px SHALL restare
riservata in ogni stato, così che l'etichetta non si sposti quando compare.
La riga di un sotto-agente SHALL NON ripetere nel corpo il tipo e la descrizione
già mostrati dalla riga. La descrizione SHALL comparire nel corpo solo quando lo
span del riassunto è davvero troncato sullo schermo (`scrollWidth > clientWidth`,
misurato al mount, a ogni cambio di testo e a ogni resize con `ResizeObserver`),
mai dalla sua lunghezza in caratteri: la stessa frase sta intera in una riga
larga e si tronca in una stretta. Il corpo, quando c'è, mostra il testo intero
senza classe `truncate`. Il tooltip della riga resta com'è.
La riga di un sotto-agente SHALL essere icona, descrizione e tempo: niente parentesi
attorno alla descrizione, niente chevron (né a riposo né in hover, né colonna
riservata) e niente nome del comando (`Explore`), che resta nel `title` della riga.
La riga resta cliccabile e si apre come prima (cursore a mano, sfondo in hover,
`aria-expanded`). Le righe degli altri tool non cambiano.
Il corpo di un sotto-agente SHALL stare nella cronologia come testo della chat: niente
fondo, niente bordo, niente box attorno alla lista delle azioni né al risultato finale
(testo semplice, a tutta larghezza sotto la riga).

#### Scenario: chevron nascosto senza hover, colonna riservata

- DATO una riga tool con corpo e il puntatore fuori
- QUANDO la riga è a riposo
- ALLORA il chevron ha opacità 0 e la colonna da 12 px è presente

#### Scenario: descrizione del sotto-agente nel corpo solo se la riga la tronca

- DATO una riga di sotto-agente con una descrizione diversa dal tipo
- QUANDO la descrizione sta intera nella riga (90 caratteri a 1440 px)
- ALLORA il corpo non la ripete
- QUANDO la riga la tronca (90 caratteri a 900 px, 45 caratteri a 390 px)
- ALLORA il corpo mostra il testo intero, senza classe `truncate`
- E una descrizione uguale al tipo non compare mai nel corpo

### Requirement: CHAT-RUN-01 — Il blocco shell di una risposta finita offre Esegui, e niente gira da solo

Un blocco di codice SHALL offrire «Esegui» e «Apri nel terminale», accanto a
Copia, solo quando valgono tutte queste condizioni:

- è dentro una risposta `assistant` con `sessionKey` e `messageId`, e la
  risposta NON è `partial` (durante lo streaming `completePartialMarkdown`,
  `client/src/components/MessageContent.tsx:59`, chiude i fence aperti e un
  comando troncato si disegnerebbe come finito);
- il blocco NON è il fence che un testo della risposta lascia aperto: Stop, il
  riavvio del server e l'errore del provider chiudono la riga con
  `partial = 0` e il testo troncato, e un fence aperto si disegna comunque
  chiuso. Su quel blocco l'intestazione dice «Troncato» al posto di Esegui;
  Apri nel terminale resta (incolla senza eseguire, CHAT-RUN-05). La regola è
  `isCommandCut` (`shared/cut-fence.ts`), la stessa della route (CMDRUN-05);
- l'etichetta del fence è `bash`, `sh`, `zsh`, `shell`, `console` o
  `shellsession`, e `runnableCommand` (funzione pura) ne estrae un comando non
  vuoto: il testo intero per le prime quattro; per `console`/`shellsession`
  solo le righe che cominciano con `$ ` o `% `, senza il prompt;
- la sessione è di un proprietario e il server ha una shell POSIX
  (`hasCommandShell`, `server/lib/command-process.ts:20`).

Il bottone NON SHALL comparire nei messaggi `user`, nei blocchi senza
etichetta, nell'anteprima dei file markdown
(`client/src/components/Editor/MarkdownPreview.tsx`), nell'editor
(`EditorTabs.tsx`), né per un ospite. `markdownComponents`
(`MessageContent.tsx:574`) SHALL restare una costante di modulo: l'abilitazione
arriva da un contesto React che solo `MessageContent` fornisce.

Nessun comando SHALL partire senza un clic su Esegui: non all'arrivo del
messaggio, non al ricarico, non al riaprire la chat, non da una scorciatoia da
tastiera. Il blocco intero SHALL girare come un solo script.

#### Scenario: una risposta finita con un blocco bash
- **GIVEN** una risposta dell'agente completa con un fence `bash` che contiene `echo ciao`
- **WHEN** la chat si apre
- **THEN** l'intestazione del blocco mostra Esegui e Apri nel terminale accanto a Copia
- **AND** nessun processo è partito (`GET /api/scripts` non ha righe nuove)

#### Scenario: mentre l'agente scrive, niente Esegui
- **GIVEN** una risposta ancora in streaming il cui fence `bash` è a metà
- **THEN** il blocco non mostra Esegui

#### Scenario: una risposta troncata dentro il fence, niente Esegui su quel blocco
- **GIVEN** una risposta con `partial = 0` chiusa da Stop, da un riavvio o da un errore, che finisce con `` ```bash\nrm -rf ./ `` senza il fence di chiusura
- **THEN** quel blocco non mostra Esegui e la sua intestazione dice «Troncato»
- **AND** un blocco della stessa risposta chiuso prima del taglio mostra Esegui
- **AND** lo mostra appena la risposta è completa

#### Scenario: console esegue solo le righe col prompt
- **WHEN** `runnableCommand('console', '$ git status\nOn branch main\n$ ls')`
- **THEN** il risultato è `git status\nls`

#### Scenario: dove il bottone non c'è
- **GIVEN** lo stesso fence `bash` in un tuo messaggio, in un file `.md` aperto nell'anteprima, e in un fence senza etichetta
- **THEN** in nessuno dei tre compare Esegui

### Requirement: CHAT-RUN-02 — Un comando distruttivo o con un segnaposto chiede un secondo passo; uno con caratteri invisibili non si esegue

`commandRisk(command)` (funzione pura) SHALL restituire le ragioni per un
secondo passo e l'eventuale blocco, valutando **tutto** il testo anche quando
il blocco di codice è collassato.

- Nessuna ragione: il clic su Esegui SHALL bastare.
- Ragioni di conferma (`rm` con `-r`/`-f`, `sudo`, `git push` forzato,
  `git reset --hard`, `git clean -f`, `git checkout -- .`, `git restore .`,
  `dd`, `mkfs`, `diskutil erase`, `chmod -R`, `chown -R`, `find … -delete`,
  `xargs rm`, `curl`/`wget` in pipe verso una shell, `kill -9`, `killall`,
  `pkill`, `launchctl bootout`, `launchctl kickstart -k`, e un segnaposto
  `<parola>` che non sia `<<` né `< file`): il clic SHALL aprire, al posto
  dell'intestazione, una striscia che nomina le ragioni con «Esegui comunque»
  e «Annulla», con il fuoco su Annulla. Nessuna finestra modale.
- Caratteri invisibili (controlli bidi U+202A–U+202E e U+2066–U+2069, larghezza
  zero U+200B–U+200D, U+2060, U+FEFF, byte C0 diversi da tab e a capo):
  Esegui NON SHALL esserci, e l'intestazione SHALL dire perché; Copia e Apri
  nel terminale restano.

#### Scenario: un ls parte al primo clic
- **GIVEN** un blocco `bash` con `ls -la`
- **WHEN** clicchi Esegui
- **THEN** il comando parte senza altre domande

#### Scenario: rm -rf chiede conferma
- **GIVEN** un blocco `bash` di 30 righe (collassato a 10) la cui riga 25 è `rm -rf build`
- **WHEN** clicchi Esegui
- **THEN** compare la striscia che nomina `rm -rf` e nessun processo è partito
- **AND** Annulla la chiude senza lanciare niente; Esegui comunque lancia il blocco

#### Scenario: un segnaposto chiede conferma
- **WHEN** `commandRisk('python3 analyze_song.py <take>.mp3')`
- **THEN** fra le ragioni c'è `placeholder`
- **AND** `commandRisk('cat <<EOF\nx\nEOF')` e `commandRisk('wc -l < file.txt')` non la contengono

#### Scenario: caratteri invisibili
- **GIVEN** un blocco `bash` con `echo ok` seguito da U+202E
- **THEN** Esegui non c'è e l'intestazione dice che il comando contiene caratteri invisibili

### Requirement: CHAT-RUN-03 — L'output si legge sotto il blocco, come in un terminale fatto bene

Dopo Esegui, sotto il blocco di codice SHALL comparire il blocco
dell'esecuzione (`data-testid="command-run"`), con:

- **intestazione**: stato (in corso con il tempo che scorre; `exit 0` con
  pallino verde; `exit N` con barra rossa a sinistra; «fermato»; «esito
  sconosciuto»), durata, cartella in cui è girato (abbreviata con `~`), e
  per un'esecuzione di un'altra giornata quando è girata;
- **azioni**: Stop mentre gira; poi Riesegui, Copia output, Manda
  all'agente (CHAT-RUN-04), Apri nel terminale (CHAT-RUN-05), Nascondi output;
- **output**: monospazio, colori SGR resi come span (16, 256, truecolor,
  grassetto, corsivo, sottolineato, dim), ogni altra sequenza ANSI tolta, di
  ogni riga solo il segmento dopo l'ultimo `\r`; mai `innerHTML`.

Mentre gira, l'output SHALL stare in un riquadro alto 16 righe che segue il
fondo, e SHALL smettere di seguirlo se chi legge scorre in su, finché non torna
in fondo. Finito, fino a 20 righe SHALL mostrarsi tutto; oltre, le **ultime** 20
con «Mostra tutte le N righe» sopra. Se il server ha tagliato righe (CMDRUN-06),
il blocco SHALL dirlo.

L'esecuzione SHALL restare legata al blocco dopo un ricarico e su ogni
dispositivo del proprietario: si mostra l'ultima esecuzione del blocco, solo se
il suo comando coincide col testo del blocco disegnato. Riesegui SHALL creare
un'esecuzione nuova, che prende il posto della precedente nella vista.

#### Scenario: un comando lento si vede mentre gira, poi chiude verde
- **GIVEN** un blocco `bash` con `for i in 1 2 3; do echo L$i; sleep 1; done`
- **WHEN** clicchi Esegui
- **THEN** entro 2 s il blocco dell'esecuzione mostra `L1` e lo stato in corso con Stop
- **AND** alla fine mostra `L1`, `L2`, `L3`, `exit 0` e una durata di circa 3 s

#### Scenario: un fallimento si vede rosso
- **GIVEN** un blocco `bash` con `echo boom >&2; exit 3`
- **WHEN** gira
- **THEN** l'intestazione mostra `exit 3` con la barra rossa e l'output `boom`

#### Scenario: Stop
- **GIVEN** un'esecuzione di `sleep 60` in corso
- **WHEN** clicchi Stop
- **THEN** entro 5 s lo stato è «fermato» e il processo non esiste più

#### Scenario: output lungo dalla coda
- **GIVEN** un'esecuzione finita di `seq 1 500`
- **THEN** si vedono le righe da 481 a 500 e «Mostra tutte le 500 righe»
- **AND** il clic le mostra tutte

#### Scenario: i colori si leggono
- **GIVEN** un'esecuzione di `printf '\033[31mrosso\033[0m ok\n'`
- **THEN** `rosso` è in uno span colorato, ` ok` no, e nel testo non resta nessun `[31m`

#### Scenario: dopo un ricarico l'esito è ancora lì
- **GIVEN** un'esecuzione finita con `exit 0`
- **WHEN** ricarichi la pagina
- **THEN** sotto lo stesso blocco ci sono di nuovo output, `exit 0` e durata

### Requirement: CHAT-RUN-04 — L'agente vede l'esecuzione solo se la mandi tu

Un'esecuzione NON SHALL entrare nel contesto dell'agente, né aprire un turno,
né scrivere una riga nella conversazione. «Manda all'agente» SHALL aggiungere in
fondo alla bozza della chat, senza sostituirla e senza inviare, un fence
`console` con `$ <comando>`, una riga `(exit N, durata, in <cartella>)` e le
ultime 50 righe dell'output senza ANSI, con il fuoco sul composer.

L'evento `topics:seed-composer` (`client/src/components/Chat/ChatPane.tsx:208-218`)
SHALL accettare `mode: 'append'`; senza `mode` SHALL sostituire, come oggi.

#### Scenario: niente arriva all'agente da solo
- **GIVEN** un'esecuzione finita in una chat
- **THEN** nessun messaggio nuovo compare nella conversazione e nessun turno parte

#### Scenario: Manda all'agente riempie la bozza
- **GIVEN** una bozza che contiene `guarda qui:`
- **WHEN** clicchi Manda all'agente su un'esecuzione di `seq 1 80` finita con `exit 0`
- **THEN** la bozza comincia con `guarda qui:` e continua con il fence che contiene `$ seq 1 80`, `exit 0` e le righe da 31 a 80
- **AND** nessun messaggio è stato inviato

### Requirement: CHAT-RUN-05 — Apri nel terminale: una shell nella stessa cartella, il comando scritto e non eseguito

«Apri nel terminale» SHALL creare una shell nella cartella in cui girerebbe
l'esecuzione (la sceglie il server da `cwdOf: <sessionKey>`, CMDRUN-05), aprirla
come pane accanto alla chat, e incollarvi il comando **senza Invio**, con
`term.paste()` di xterm alla prima schermata della shell. Se il comando ha più
righe e la shell non ha il bracketed paste acceso, NON SHALL incollare niente:
il comando va negli appunti e un avviso lo dice. Nessun byte di controllo
diverso da tab e a capo SHALL arrivare alla shell: un `\r` diventa a capo, gli
altri (C0, DEL) si tolgono, perché un `ESC[201~` chiuderebbe il bracketed paste
e farebbe girare le righe dopo. È l'uscita per ciò che
l'esecuzione in linea non può fare: un `sudo` senza il canale di CHAT-RUN-06, login, prompt, modificare il
comando prima di lanciarlo.

#### Scenario: sudo va nel terminale
- **GIVEN** un blocco `bash` con `sudo wg-quick up edm`
- **WHEN** clicchi Apri nel terminale
- **THEN** si apre una pane terminale la cui shell è nella cartella della chat
- **AND** la riga di comando contiene `sudo wg-quick up edm` e nessun comando è stato eseguito

#### Scenario: un blocco di due righe non parte a metà
- **GIVEN** un blocco `bash` con `cd app\nbun test`
- **WHEN** clicchi Apri nel terminale
- **THEN** la shell mostra entrambe le righe nella riga di comando e nessuna è stata eseguita

#### Scenario: un byte di controllo non chiude l'incolla
- **GIVEN** un blocco `bash` con `echo safe`, `ESC[201~`, a capo, `touch x`
- **WHEN** clicchi Apri nel terminale
- **THEN** alla shell arrivano `echo safe[201~` e `touch x` senza l'ESC, e nessuna riga è stata eseguita

### Requirement: CHAT-BROWSER-01 — Un'apertura del browser lascia un segno nel turno, e il segno non si piega

Una chiamata riuscita di `open_browser_pane` (anche col prefisso `mcp__topics__`) o di
`browser_open` SHALL essere resa nel transcript come un **segno di browser aperto** al
posto della riga generica di tool MCP. Il segno SHALL mostrare: il favicon della
pagina (un'icona di globo finché manca), un titolo (il nome dato dall'agente, altrimenti
il titolo della pagina, altrimenti il dominio), il dominio, e lo stato corrente della
pagina (nella finestra della topic, in una tab, chiusa, non a schermo). Il segno NON
SHALL contenere una webview, uno stream o un'immagine della pagina.

Il segno SHALL stare nel punto del turno in cui la chiamata è avvenuta e SHALL restare
visibile anche dopo:

- NON SHALL entrare nella riga di sintesi di un gruppo di tool (`CHAT-TOOL-02`): il
  gruppo si spezza attorno al segno e i suoi conteggi non lo includono;
- NON SHALL essere nascosto dal riepilogo di un turno finito: come un'immagine, resta
  fra ciò che si vede, prima della risposta, nell'ordine in cui è comparso;
- nella chat di un task (`CHAT-TOOL-06`), dove l'accordion ripiega messaggi interi e
  non riordina, i segni di un tratto piegato SHALL comparire nella riga di riepilogo
  dell'accordion, con lo stesso titolo e lo stesso clic.

Dentro uno stesso messaggio, aperture successive sullo stesso contesto SHALL produrre
un segno solo, nella posizione della prima, che mostra l'ultima pagina aperta e quante
sono; aperto, il segno SHALL elencarle in ordine. Aperture su contesti diversi SHALL
restare segni distinti.

Un'apertura fallita (tool in errore) NON SHALL diventare un segno: resta la riga di tool
di sempre, col suo errore, dentro il gruppo.

#### Scenario: l'apertura si vede nel punto del turno in cui è successa
- **GIVEN** un turno finito con 12 tool call, di cui la settima è `open_browser_pane` riuscita su `http://localhost:5173/` con titolo «Vite App», e una risposta finale
- **WHEN** l'utente apre la chat
- **THEN** fra il riepilogo piegato del lavoro e la risposta si vede un segno con titolo «Vite App» e dominio `localhost:5173`
- **AND** la riga di riepilogo conta 11 azioni, non 12

#### Scenario: fuori dalla riga «N azioni» mentre il turno scorre
- **GIVEN** un turno in streaming con tre `Read`, un `open_browser_pane` riuscito e altri tre `Read`
- **WHEN** i tool sono completati
- **THEN** il transcript mostra il gruppo dei primi tre, il segno, e il gruppo degli ultimi tre, in quest'ordine

#### Scenario: tre aperture sullo stesso contesto fanno un segno solo
- **GIVEN** un messaggio con tre `open_browser_pane` riuscite sullo stesso `contextId`, su `/a`, `/b` e `/c` dello stesso sito
- **WHEN** il messaggio si disegna
- **THEN** c'è un solo segno, che mostra la pagina `/c` e dice «3 pagine»
- **AND** aprendolo si leggono le tre pagine in ordine

#### Scenario: due contesti, due segni
- **GIVEN** un messaggio con due `open_browser_pane` riuscite con `name` «App» e «Report» su due contesti diversi
- **WHEN** il messaggio si disegna
- **THEN** ci sono due segni, «App» e «Report»

#### Scenario: un'apertura fallita non finge di essersi aperta
- **GIVEN** una `open_browser_pane` in errore «navigation failed: goto: net::ERR_CONNECTION_REFUSED»
- **WHEN** il messaggio si disegna
- **THEN** non c'è nessun segno di browser aperto
- **AND** la chiamata è una riga di tool in errore, contata negli errori del suo gruppo

#### Scenario: un'apertura che non dichiara l'errore ma non ha caricato niente
- **GIVEN** nella chat di un task una `open_browser_pane` il cui risultato comincia con «navigation failed: goto: net::ERR_CONNECTION_REFUSED» e prosegue con «Browser context ready at …» (lì la navigazione non è fatale e la chiamata non è in errore), oppure una `browser_open` del percorso SDK che risponde `{error}` su una pane nativa
- **WHEN** il messaggio si disegna
- **THEN** non c'è nessun segno di browser aperto
- **AND** la chiamata resta la riga di tool generica che era

#### Scenario: nella chat di un task il segno sta nel riepilogo dell'accordion
- **GIVEN** la chat di un task con un tratto di lavoro piegato che contiene una `open_browser_pane` riuscita con `name` «Darkroom»
- **WHEN** l'utente guarda l'accordion chiuso
- **THEN** la riga di riepilogo mostra «Darkroom» col favicon della pagina
- **AND** i messaggi dell'accordion restano nel loro ordine

### Requirement: CHAT-BROWSER-02 — Il segno porta alla pagina, e la riapre se è stata chiusa

Un clic sul segno SHALL portare l'utente alla pagina di quel contesto nella superficie
in cui vive ora, in quest'ordine: una tab del layout (focalizzata), una tab del task
(il task si apre), la finestra della topic della chat che si sta guardando (la scheda
si attiva e la finestra, se nascosta, torna ridotta). Se la pagina non vive in nessuna
superficie, il clic SHALL riaprirla nella finestra della topic sullo stesso contesto e
sull'ultimo URL del segno; se quella chat non può ospitare una finestra (chat dentro una
finestra di progetto) SHALL aprirla come tab sullo stesso contesto. Un clic sul segno
SHALL NOT creare un contesto nuovo.

Sotto 768 px, dove nessuna finestra è disegnata, il clic SHALL mostrare la pagina a tutto
schermo su quel dispositivo, sullo stesso contesto, sia che viva in una finestra sia che
sia chiusa, e SHALL NOT scrivere nello stato condiviso: la finestra e le tab degli altri
dispositivi restano come sono.
La vista SHALL mostrare la pagina del server, mai una cornice del dispositivo sullo
stesso indirizzo, e «indietro» del telefono SHALL chiuderla lasciando la chat nel punto
in cui era.

Lo stato scritto sul segno SHALL essere derivato dalle superfici vive e aggiornarsi
quando la pagina cambia superficie o si chiude, senza ricaricare la chat. Il segno SHALL
essere raggiungibile da tastiera, con l'URL intero come nome accessibile.

#### Scenario: la pagina è nella finestra della topic
- **GIVEN** un segno il cui contesto è una scheda della finestra della topic, con la finestra nascosta
- **WHEN** l'utente clicca il segno
- **THEN** la finestra torna ridotta con quella scheda attiva
- **AND** il layout non cambia

#### Scenario: la pagina è diventata una tab
- **GIVEN** un segno il cui contesto è stato portato nel layout come tab
- **WHEN** l'utente clicca il segno
- **THEN** quella tab prende il focus e la finestra della topic non si apre

#### Scenario: la pagina è stata chiusa
- **GIVEN** un segno il cui contesto non è più in nessuna superficie
- **WHEN** l'utente guarda il segno
- **THEN** lo stato dice «chiuso»
- **WHEN** l'utente lo clicca
- **THEN** la pagina si riapre nella finestra della topic sullo stesso contesto
- **AND** lo stato diventa «nella finestra»

#### Scenario: dal telefono la pagina della finestra del Mac
- **GIVEN** un segno il cui contesto è nella finestra della topic, guardata a 390 px
- **WHEN** l'utente tocca il segno 25 volte, chiudendo ogni volta
- **THEN** la pagina compare a tutto schermo
- **AND** il server ha un contesto solo per quella pagina e nessuna tab nuova
- **AND** lo stato della finestra condivisa non cambia

#### Scenario: «indietro» dalla pagina a tutto schermo
- **GIVEN** la pagina a tutto schermo aperta da un segno
- **WHEN** l'utente va indietro
- **THEN** la pagina si chiude, l'indirizzo è quello di prima e il segno è dove stava

#### Scenario: lo stato segue la pagina
- **GIVEN** un segno con stato «nella finestra»
- **WHEN** l'utente chiude la scheda dalla finestra
- **THEN** il segno dice «chiuso» senza ricaricare la chat

### Requirement: CHAT-BROWSER-03 — Le righe già scritte diventano segni con quello che hanno

Il segno SHALL comparire anche sulle chiamate già salvate prima di questa change, con il
dettaglio registrato come tool MCP generico: il client SHALL riderivarle dal nome del
tool e dagli argomenti. Senza titolo nel risultato il segno SHALL mostrare il dominio
dell'URL; senza `contextId` SHALL usare il contesto predefinito della topic della chat
per il clic. Nessun dato storico SHALL essere riscritto.

#### Scenario: una riga vecchia senza risultato
- **GIVEN** una `open_browser_pane` salvata ad agosto con `args.url` = `http://127.0.0.1:3535/p/profilo` e nessun risultato
- **WHEN** la chat si apre
- **THEN** si vede un segno col dominio `127.0.0.1:3535`
- **AND** nessuna riga del DB cambia

#### Scenario: una riga vecchia col titolo nel risultato
- **GIVEN** una chiamata salvata col risultato `Opened browser pane at https://example.com/ (title: Example Domain)` e senza `contextId`
- **WHEN** la chat si apre
- **THEN** il segno mostra «Example Domain» e il dominio `example.com`

### Requirement: CHAT-BROWSER-04 — Una finestra chiusa tace, anche se la sua pagina resta viva

Chiudere la finestra del browser di una topic SHALL fermare l'audio e i video delle sue
pagine, anche se la vista nativa resta parcheggiata (nascosta) per conservare storia e
moduli. Una pagina solo nascosta da un cambio di scheda o di topic SHALL continuare a
suonare, come fa un browser con una scheda in secondo piano.

#### Scenario: un mp3 aperto da un agente, poi la X
- **GIVEN** una finestra browser della topic che riproduce un `.mp3`
- **WHEN** la persona chiude la finestra con la X
- **THEN** la pagina riceve lo script che mette in pausa i suoi media

#### Scenario: il brano dopo resta muto
- **GIVEN** una finestra browser della topic chiusa con la X mentre suonava una playlist
- **WHEN** nella pagina parcheggiata parte un altro `<audio>` o `<video>` (brano successivo, autoplay, pagina nuova aperta da un agente)
- **THEN** quel media viene messo in pausa appena parte, finché la finestra resta chiusa
- **AND** riaperta la finestra la guardia si toglie e la persona può rimettere play
- **AND** restano fuori, dichiarati: i frame di un altro dominio e l'audio Web Audio (`AudioContext`)

#### Scenario: un cambio di scheda non ferma la musica
- **GIVEN** una scheda browser che riproduce audio
- **WHEN** la persona passa a un'altra scheda o topic
- **THEN** alla pagina non arriva nessuna pausa

### Requirement: CHAT-BROWSER-05 — Chiudere una scheda ferma la sua pagina

Chiudere UNA scheda della finestra browser di una topic con la sua X SHALL fermare l'audio
e i video di quella pagina, e SHALL lasciare la finestra e le altre schede dove sono. Sul
motore nativo la vista della scheda chiusa SHALL essere chiusa (distrutta), non solo nascosta.

#### Scenario: una scheda che suona, poi la sua X
- **GIVEN** una finestra con due schede, la prima riproduce un audio vero
- **WHEN** la persona chiude la prima scheda con la sua X
- **THEN** nessun media suona più e la seconda scheda resta nella finestra

#### Scenario: la vista nativa della scheda chiusa viene chiusa
- **GIVEN** una scheda con la sua vista nativa aperta
- **WHEN** la scheda viene chiusa (il suo pannello si smonta)
- **THEN** la shell riceve `browser_close` per quella vista

### Requirement: CHAT-COMPACT-05 — La compattazione compra margine, non pochi giri

Sul motore nativo una compattazione SHALL riportare la conversazione abbastanza
sotto la soglia da durare: ogni compattazione cambia il prefisso della richiesta e
fa riscrivere in cache l'intera storia, quindi compattare spesso costa più di
compattare di più. La soglia SHALL essere 0,85 della finestra quando la stima è
calibrata sui conteggi dell'API e 0,75 finché non lo è; l'obiettivo SHALL essere
0,40. Ogni giro SHALL lasciare una riga di log con la chat, i token in ingresso,
letti e scritti in cache, in uscita, e se ha compattato.

#### Scenario: una sessione lunga compatta meno e riscrive meno

- **GIVEN** una storia che cresce di 8k token a giro per 120 giri su 200k
- **WHEN** si confrontano le costanti nuove con 0,75 / 0,55
- **THEN** le compattazioni sono al massimo la metà e i token riscritti in cache
  almeno il 40% in meno

### Requirement: COMPOSER-BAR-01 — The session controls are a low bar under the field

The chat composer SHALL carry its session controls (autonomy, speed, context,
model, effort) in a bar OUTSIDE the field's card, directly underneath it. The
band under the card SHALL be at most 44px high (it was 50px), the form keeping
an 8px margin like the task drawer composer. The bar SHALL always show the
current effort next to the model, with provider Automatic too.

#### Scenario: a low band and a visible effort

- **GIVEN** an open chat topic
- **WHEN** the composer is measured
- **THEN** the controls bar SHALL start at or below the card's bottom edge
- **AND** the band from the card bottom to the input area bottom SHALL be at most 44px
- **AND** the effort badge SHALL be visible in the bar without opening a menu

### Requirement: COMPOSER-BAR-02 — The controls bar fits the phone

On a phone the controls bar SHALL keep every control inside the viewport
without scrolling sideways: the model chip is the only elastic one and
truncates its label. Every control SHALL keep a touch target of at least 44px.

#### Scenario: nothing cut at 402 and 375 wide

- **GIVEN** an open chat topic on a 402x874 or 375x812 touch viewport
- **WHEN** the controls bar is measured
- **THEN** the bar SHALL NOT scroll horizontally
- **AND** every child SHALL lie within the viewport
- **AND** every child SHALL be at least 44px wide and high

### Requirement: CHAT-LIVE-TEXT-01 — Live text and tool commands arrive as written, with no added delay

The Claude CLI provider SHALL forward each `text_delta` partial to the chat the moment it arrives, and the complete-block snapshot that follows SHALL add only the part not already streamed. A still-streaming tool command SHALL be surfaced at most every 50 ms while its `partial_json` arrives. The client SHALL NOT add a timed reveal on top of what arrives.

#### Scenario: text is not delivered in one lump per block

- **GIVEN** a turn on the Claude CLI that writes a reply
- **WHEN** the CLI emits text_delta partials
- **THEN** each piece SHALL reach the handler synchronously
- **AND** the snapshot of the finished block SHALL emit only the remainder

### Requirement: CHAT-LIVE-TEXT-02 — Live pieces fade in where they stand, with no delay

Each piece of text that arrives while a turn is being written, each piece of a tool command written live, and each tool row born during the live turn SHALL fade from transparent to opaque in 150 ms, already in its final place. The text SHALL be in the DOM from the render it arrives in; only its opacity SHALL change, never its layout. Text already present when the message mounts (history, a remount mid-turn) SHALL NOT fade; a piece SHALL fade once, from the frame it first appears, and never again; `prefers-reduced-motion` and a window without focus SHALL turn the fade off.

#### Scenario: the fade never holds text back

- **GIVEN** a reply streaming in pieces
- **WHEN** a piece arrives
- **THEN** the rendered text SHALL contain it in the same render
- **AND** each piece SHALL be its own span in arrival order, and only the pieces younger than 150 ms SHALL animate

### Requirement: NATIVE-WRITE-ROOTS-01 — Radici di scrittura in più, dichiarate per workspace e fuori da ogni workspace

`write_file` e `edit_file` del provider nativo SHALL scrivere fuori dal workspace solo
dentro le cartelle elencate per quel workspace in `native-write-roots.json`, nella
cartella dati dell'app (fuori da ogni workspace, così un agente non allarga il proprio
perimetro). Un file mancante, illeggibile o malformato SHALL valere nessuna radice in più;
la radice del disco SHALL essere scartata.

#### Scenario: scrittura in una radice dichiarata
- **GIVEN** `~/bin` elencata per il workspace
- **THEN** una scrittura in `~/bin/x` SHALL passare, una in `~/altro/x` SHALL essere rifiutata

### Requirement: CLIENT-SILENT-ERR-01 — Un errore del client non sparisce in silenzio

Un handler WS che lancia, un frame malformato, il reload della history che fallisce, un listener della coda che lancia e uno `setItem` che fallisce SHALL lasciare un `console.error` o `console.warn`; lo storage in errore SHALL essere esposto al chiamante, e uno Stop rifiutato SHALL mostrare un errore visibile senza dire che il processo si è fermato.

#### Scenario: setItem della coda fallisce
- **GIVEN** uno storage la cui `setItem` lancia
- **THEN** l'accodamento SHALL loggare un warn e `hasQueuePersistError` SHALL essere vero

### Requirement: CHAT-TASK-CARD-01 — A chat sees the board cards it uses, and hears how they end

A call of a card tool (`create_task`, `update_task`, `comment_task`, `get_task`, `board_create`, `board_status`, `board_review`, `board_comment`, `board_land`, `review_task`, bare, prefixed or through the gateway) SHALL be drawn in the transcript as a card with the card's title (also when the call names the card by its 8-character short id), its live state from the board store (backlog, todo, in progress, review, done, failed), machine, model, delivery branch, checks and preview image, and the action of that turn; a click SHALL open the card's drawer. A card the chat created or sent back to work, and that is not yet in review or done, SHALL be named in the chat's background work line and in its sidebar row. When such a card reaches review or done, or fails, the chat that opened it SHALL be woken once with the status, branch, checks, the first line of the report and the link; a repeated identical outcome SHALL wake nobody, and neither SHALL a card the chat only read. A wake SHALL need something the chat was not told yet (a delivery, a commit the card comes back with, a red check, a question for a person, a failed or conflicting land, done, failed): queued lands, rounds of CI and merge queue of a card approved for its land, and server restarts SHALL wake nobody, because what was told is stored. A card sent back with no decision to land it, or reopened after done, SHALL wake again when it returns, even with the same delivery. An outcome that did not reach the chat (route failed, restart while it waited) SHALL NOT count as told. A failed or conflicting land SHALL wake also when it sends the card back to work, and SHALL be named in the first line. The report line SHALL skip the comments written by the chat being woken. A review or done SHALL wait for a quiet stretch of 3 minutes (never more than 15 after the first) so a burst is one turn; a failure, or a review carrying a question for a person, goes after 1.5 s and takes the waiting outcomes with it.

#### Scenario: A card goes from todo to review under the reader
- **GIVEN** a chat whose transcript holds its `create_task` call
- **WHEN** the card moves to in progress and then to review on the board
- **THEN** the transcript card SHALL change state without a reload and the background work line SHALL leave when the card reaches review

#### Scenario: One wake per outcome
- **GIVEN** a card opened by a chat
- **WHEN** it is taken to review and the same frame arrives again
- **THEN** the chat SHALL receive exactly one message

#### Scenario: An approved card goes round
- **GIVEN** a chat already told of a delivery, and the card queued for its land
- **WHEN** the land is queued again, the card leaves review and comes back with that delivery, or the server restarts
- **THEN** the chat SHALL receive nothing, and SHALL be woken again by a new delivery, a red check, a question or a failed land

### Requirement: REASONING-TRANSLATE-01 — Il ragionamento si legge nella lingua della chat, e quando non si può tradurre resta l'originale

Il riassunto del ragionamento (la riga «Thinking») arriva dal modello spesso in inglese anche in una chat italiana. Dove la macchina sa tradurre (framework Translation di Apple, sul dispositivo, gratis), il testo SHALL comparire nella lingua della chat, frase per frase mentre scorre, nella finestra della riga che già c'è. La lingua della chat è l'impostazione «lingua di risposta» e, su «auto», la lingua dell'interfaccia. Si traduce solo se la lingua rilevata del blocco è diversa e il blocco è abbastanza lungo da riconoscerla con sicurezza. Ogni frase tradotta SHALL essere salvata, così alla ricarica non si traduce di nuovo. Senza traduttore (non macOS 26, nessun compilatore Swift, lingua non installata, errore) la riga SHALL restare identica a oggi, senza errori visibili. Un controllo «Originale» SHALL dare indietro il testo del modello senza cambiare l'altezza della riga: la fine del turno non sposta niente.

#### Scenario: Ragionamento inglese in una chat italiana
- **GIVEN** una chat con lingua di risposta italiana e un traduttore disponibile
- **WHEN** il modello ragiona in inglese
- **THEN** la riga Thinking SHALL mostrare le frasi in italiano man mano che si chiudono, e a fine turno la riga, la risposta e la riga di dettagli SHALL muoversi di 0 px

#### Scenario: Stessa lingua, testo cortissimo, traduttore assente
- **GIVEN** un ragionamento già nella lingua della chat, oppure più corto di una frase, oppure nessun traduttore
- **WHEN** la riga si disegna
- **THEN** il testo SHALL restare quello del modello e nessun errore SHALL comparire

#### Scenario: Ricarica
- **GIVEN** un blocco già tradotto
- **WHEN** la persona riapre la chat e la riga
- **THEN** le frasi SHALL arrivare dalla cache salvata, senza chiamare di nuovo il traduttore

### Requirement: CHAT-06 — Tempo dalla fine del turno nella riga della sidebar
La riga di una chat finita SHALL mostrare, dopo l'anteprima, il tempo trascorso ("· 34m ago"), in uno span proprio che non viene troncato insieme all'anteprima.

#### Scenario: Anteprima lunga
- **GIVEN** una chat finita con un ultimo messaggio molto lungo
- **WHEN** la riga si disegna a 375 o a 1440 px
- **THEN** il tempo SHALL restare visibile per intero e l'anteprima SHALL troncarsi prima di lui

### Requirement: CCLI-13 - Un lavoro interno non paga il contesto dell'utente

Un one-shot interno (titolo, giudice, scelta del modello) SHALL partire senza i
CLAUDE.md, lo stile di output e gli hook dell'utente: `--settings` SHALL portare
`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `outputStyle: "default"` e
`disableAllHooks: true`, nello stesso blocco delle altre leve (CCLI-07). Le
sorgenti delle impostazioni SHALL restare `user,project,local`: l'`env`
dell'utente può instradare la CLI, come fa il proxy degli account.

Una risposta che l'utente legge (modifica di un messaggio, rigenerazione, ripiego
SSE) SHALL dichiararsi `userFacing` e SHALL tenere quel contesto.

PERCHÉ: la CLI mette in cache solo fino alla fine di un prompt che cambia a ogni
chiamata, quindi quel contesto veniva riscritto nella cache da 1 h, a prezzo
doppio, a ogni titolo. Misura del 14/10 (CLI 2.1.299): da 14.879 a 1.722 token di
prefisso, da $0,0596 a $0,0069 a chiamata.

#### Scenario: titolo di una chat
- WHEN parte un one-shot interno
- THEN gli argomenti portano le tre leve, e togliendone una qualsiasi il banco va rosso

#### Scenario: modifica di un messaggio
- WHEN l'utente modifica un messaggio e la risposta passa dal one-shot
- THEN il one-shot porta solo `CLAUDE_CODE_DISABLE_AUTO_MEMORY`

### Requirement: CHAT-MEDIA-BOX-01 — Un'immagine di un messaggio occupa il suo spazio prima di caricarsi

Un'immagine disegnata in chat (`MediaImage`: il marcatore `MEDIA:`, un
`[Attached file: …]`, l'array `media`, un'immagine markdown su un percorso locale)
SHALL occupare il suo riquadro finale prima che i suoi byte arrivino, così che il
caricamento non sposti niente sotto gli occhi di chi legge.

Il server SHALL mandare con ogni messaggio che esce verso i client (pagina di
`/api/history`, frame `message:new` e `message:media`) un campo
`mediaSizes: { <percorso>: [larghezza, altezza] }` per le immagini PNG, JPEG, GIF e
WebP di cui legge l'intestazione, con larghezza e altezza scambiate per un JPEG
ruotato dall'EXIF. Le dimensioni NON SHALL essere salvate nel database: si leggono
all'uscita, dal file, con una cache per percorso e `mtime`.

Il client SHALL dare all'immagine, fino al suo caricamento, lo stesso riquadro che
il browser le darà a caricamento avvenuto (`max-w-full max-h-80`, proporzioni
mantenute, mai ingrandita), e dopo il caricamento SHALL lasciarla dimensionarsi da
sé come prima.

Senza `mediaSizes` (server che non le manda, file illeggibile, SVG, immagine
remota) il comportamento SHALL restare quello di prima: l'immagine cresce quando
arriva. Un client che non conosce il campo lo ignora.

Finché i byte non arrivano, il riquadro SHALL leggersi come il posto di
un'immagine e non come un buco: una tinta neutra del tema, in chiaro e in scuro,
senza animazioni. Il sipario della lista (TOPIC-FIRST-01) NON SHALL aspettare
un'immagine in vista che ha già il suo riquadro, perché il suo arrivo non sposta
niente; un'immagine senza riquadro resta aspettata come prima.

La bolla di chi invia un'immagine allegata (file scelto, incollato, o primo
messaggio di una bozza) è disegnata prima che il server abbia la riga: il client
SHALL metterci le dimensioni lette dal file nel composer, sotto lo stesso percorso
con cui `MediaImage` le cerca. L'invio NON SHALL aspettare quella lettura più di
mezzo secondo.

#### Scenario: una risposta con immagine arrivata mentre la persona era via
- **GIVEN** una chat letta, con la copia locale scritta, e una risposta con
  un'immagine arrivata sul server dopo
- **WHEN** la persona ricarica con la prima pagina trattenuta e l'immagine lenta
- **THEN** la risposta compare in fondo con il riquadro dell'immagine già alto
  quanto l'immagine, e il CLS del ritorno è ≤ 0,01 (prima 0,034)

#### Scenario: un'immagine che arriva dal vivo
- **GIVEN** una chat aperta, ferma in fondo
- **WHEN** arriva dal server un messaggio con un'immagine (`message:new`), oppure le
  immagini di fine turno (`message:media`), e i byte dell'immagine tardano
- **THEN** il riquadro dell'immagine è già alto quanto l'immagine, e il CLS è ≤ 0,01

#### Scenario: una topic visitata con un'immagine in vista si scopre senza aspettarne i byte
- **GIVEN** una topic letta, con la copia locale scritta, la cui ultima risposta
  ha un'immagine di dimensioni note
- **WHEN** la persona torna sulla topic dal suo tab e i byte dell'immagine tardano
  1,5 s
- **THEN** il sipario si alza prima che i byte arrivino, in un numero di frame
  lontano dal tetto duro del sipario (prima: al tetto, 74-75 frame, ~1270 ms),
  l'immagine è già alta quanto sarà, e il CLS è ≤ 0,01

#### Scenario: la bolla di chi allega un'immagine
- **GIVEN** una chat aperta, ferma in fondo
- **WHEN** la persona allega un PNG e invia, e i byte dell'immagine tardano
- **THEN** la bolla compare con il riquadro dell'immagine già alto quanto
  l'immagine, e il CLS è ≤ 0,01 (prima 0,0488)

#### Scenario: senza dimensioni, come prima
- **GIVEN** un messaggio con un'immagine il cui file il server non sa leggere
- **THEN** il messaggio non porta `mediaSizes` e l'immagine si disegna come prima

### Requirement: CHAT-FIND-01 — La chat cerca nella conversazione intera, uscite degli strumenti comprese, sul server

Il cercatore della chat NON SHALL cercare nelle righe montate dalla lista
virtuale (`MessageList.tsx:2111,2267`), e NON SHALL cercare l'uscita degli
strumenti nei dati del client. Il client non la riceve: la storia la toglie
(`server/routes/history.ts:136-143,266`, `shared/lean-tool-call.ts:305,433-436,516`).

SHALL chiedere i risultati alla rotta `POST /api/history-find`
(`{ sessionKey, query, matchCase }`, in `server/routes/history.ts`). La rotta
SHALL leggere tutti i messaggi attivi della sessione con le uscite rimesse da
`message_tool_outputs`, e SHALL rispondere
`{ total, hits: [{ messageId, part, toolCallId?, offset }], truncated }`, con
`total` esatto e al più 5.000 posizioni. La rotta NON SHALL essere aperta agli
ospiti (`server/lib/grants.ts:101`).

In ogni messaggio SHALL cercare: il testo; i ragionamenti; il comando o gli
argomenti e l'uscita di ogni strumento (dal `detail` validato, o da `result`
quando `detail` manca). NON SHALL cercare nei comandi lanciati da chi scrive
(`CommandRunBlock`), che non sono messaggi. La ricerca SHALL essere una
funzione pura (`shared/chat-find.ts`), la stessa per la rotta e per il client,
e SHALL dare per ogni risultato `messageId`, la parte (`text`, `thinking`,
`tool` con `toolCallId`) e la posizione.

Il messaggio in streaming SHALL essere cercato nel client, sul testo ricevuto
dal vivo; i suoi risultati SHALL sostituire quelli della rotta per lo stesso
`messageId`. La barra SHALL chiedere alla rotta 250 ms dopo l'ultima lettera,
annullando la richiesta precedente, e di nuovo a fine turno.

I risultati SHALL essere nell'ordine in cui la conversazione li mostra, dal
primo messaggio all'ultimo. Il primo passo avanti da fermo SHALL essere il
primo risultato **sotto** la posizione di lettura, e il primo indietro il primo
sopra (poi BROWSER-FIND-01 per il ciclo).

Senza maiuscole/minuscole il confronto SHALL ignorare le maiuscole; una parola
vuota SHALL dare zero risultati. Oltre 5.000 risultati il contatore SHALL dire
«oltre 5000».

Per un ospite di una chat condivisa la barra SHALL cercare solo nel testo e nei
ragionamenti che il client ha.

#### Scenario: una parola solo nel primo messaggio di una chat lunga
- **GIVEN** una chat con più messaggi di quanti ne porti la prima pagina (`HISTORY_FIRST_PAGE`) e la parola «zibaldone» solo nel primo
- **WHEN** apro la chat e cerco «zibaldone»
- **THEN** il contatore arriva a «1 di 1» senza che la lista cambi righe sotto gli occhi
- **AND** con Invio la riga del primo messaggio è in vista

#### Scenario: una parola solo nell'uscita di uno strumento
- **GIVEN** una risposta con una chiamata a uno strumento chiusa, la cui uscita contiene «ENOENT» e sta in `message_tool_outputs`
- **WHEN** cerco «ENOENT»
- **THEN** il contatore dice almeno un risultato

#### Scenario: la funzione pura
- **WHEN** `chatFind([{ id: 'a', content: 'Uno uno' }], 'uno', { matchCase: false })`
- **THEN** il risultato ha due voci su `messageId: 'a'`, parte `text`, posizioni 0 e 4

### Requirement: CHAT-FIND-02 — Arrivare su un risultato lo mostra, anche se era chiuso

Andare su un risultato SHALL:

- portare la sua riga al centro della vista, con il salto che già usa la
  palette (`requestScrollToMessage`, `MessageList.tsx:1384-1460`), che unisce la
  storia mancante (`'apply'`) solo in questo momento;
- aprire la sezione dei ragionamenti o dello strumento che lo contiene, se è
  chiusa, e lasciarla aperta dopo; una riga di strumento SHALL chiedere il suo
  testo intero con la richiesta che c'è già (`ToolCallRow.tsx:274-283`) prima
  di evidenziare;
- espandere il corpo se il risultato è oltre il taglio di `clampBody`
  (`Chat/clampBody.ts:14`);
- evidenziare la parola nel testo a schermo con la CSS Custom Highlight API
  (`CSS.highlights`), il corrente con un colore suo, senza modificare il DOM
  della riga. Dove la parola non si ritrova nel testo a schermo (markdown che la
  spezza, uscita disegnata in parte) SHALL evidenziare la riga intera
  (`chat-msg-jump-highlight`).

Chiudere la barra SHALL togliere ogni evidenziazione e NON SHALL richiudere le
sezioni aperte.

#### Scenario: la sezione chiusa si apre
- **GIVEN** il risultato corrente dentro l'uscita di uno strumento chiuso
- **WHEN** ci arrivo con Invio
- **THEN** la sezione è aperta e la parola ha l'evidenziazione del corrente

#### Scenario: nessun layout shift dall'evidenziazione
- **GIVEN** una riga montata con tre risultati
- **WHEN** la barra li evidenzia
- **THEN** l'altezza della riga non cambia

### Requirement: CHAT-FIND-03 — Mentre l'agente scrive il conteggio cresce, e non ti sposta

Con la barra aperta su una chat in streaming, il cercatore SHALL ricercare il
messaggio in corso quando il suo testo cambia, al più ogni 120 ms. I risultati
nuovi SHALL aggiungersi al totale; l'indice e la posizione del risultato
corrente NON SHALL cambiare, e la lista NON SHALL scorrere da sola per un
risultato nuovo.

#### Scenario: un risultato nuovo in coda
- **GIVEN** la barra su «3 di 5» e un turno in streaming
- **WHEN** l'agente scrive la parola cercata
- **THEN** il contatore dice «3 di 6»
- **AND** la vista non si è spostata

### Requirement: CHAT-COMPACT-06 — Un agente compatta a un tetto in token, non a una frazione di 1M

Sul motore nativo la chat di un agente SHALL compattare, all'inizio di un turno che porta una richiesta sua, oltre il tetto `compactAtTokens` che l'agente dichiara in `agent-engine.json` se è sotto la soglia della finestra, e SHALL tornare al tetto per 0,40/0,85. Altrove (a metà turno, nelle riprese, nei nudge e nelle sveglie, senza tetto) SHALL valere la finestra. Il tetto SHALL valere anche nel binario Rust `turn-host` e non SHALL tagliare i risultati recenti dei tool.

#### Scenario: una chat da 300k su una finestra da 1M

- **GIVEN** una conversazione di circa 300k token stimati su un modello da 1M
- **WHEN** l'agente che la possiede non ha un tetto
- **THEN** non si compatta
- **WHEN** l'agente ha un tetto di 200k
- **THEN** si compatta e la storia scende sotto 94k, con la richiesta iniziale ancora in testa

#### Scenario: un tetto comune per le chat senza un tetto proprio

- **GIVEN** `chats.compactAtTokens` in `agent-engine.json` e un agente col suo tetto
- **WHEN** una chat di un altro agente, o di nessuno, riceve un messaggio di una persona
- **THEN** vale il tetto comune, mentre l'agente tiene il suo
- **AND** senza quella voce la chat si compatta solo alla soglia della finestra

#### Scenario: un turno pieno di tool non perde la richiesta

- **GIVEN** una chat oltre il tetto e un turno di cinque giri che leggono 40k caratteri ciascuno
- **THEN** si compatta una volta sola, all'inizio, e ogni richiesta del turno contiene il messaggio della persona

#### Scenario: il tetto non alza mai la soglia

- **GIVEN** un modello da 200k (soglia 170k) e un tetto di 200k
- **THEN** soglia e obiettivo restano quelli della finestra

#### Scenario: una ripresa non perde la richiesta che riprende

- **GIVEN** la chat di un agente oltre il tetto, il cui ultimo turno è stato tagliato (giri finiti o riavvio)
- **WHEN** il turno dopo è la ripresa («Carry on…», la nota dopo il riavvio) o un nudge del goal o di un hook, o una sveglia (fine di un comando, risultati dei sotto-agenti, esito di una card)
- **THEN** non si compatta al tetto, e la richiesta che la ripresa continua resta nella storia

#### Scenario: un messaggio di Attilio su Discord prende il tetto

- **GIVEN** il messaggio di una persona che jarvis-channels manda a Topics come `dispatched`, con il suo `sender`
- **THEN** il turno non è una continuazione e il tetto vale

### Requirement: CHAT-QUEUE-09 — A sender that asks to deliver when idle waits for the turn's end

Opt-in per request, for a sender that cannot retry (a channel bridge). A
`POST /api/chat` with `deliverWhenIdle: true` on a session whose turn is
running SHALL be answered 202 `queued_until_idle` instead of
`stream_in_flight`. The message SHALL NOT interrupt the running turn and SHALL
go as a turn of its own, with the same key, author and sender kind, once the
session is free (CHAT-QUEUE-08's return path). The hold is in memory: a restart
before the turn ends hands the message back to the sender's own retry.
Without the flag CHAT-QUEUE-07 applies unchanged.

#### Scenario: a message for a working session waits and is then sent

- **GIVEN** a session with a turn running
- **WHEN** a message arrives with `deliverWhenIdle: true`
- **THEN** the answer is 202, the turn is not interrupted, and the message becomes a turn of its own when the first ends

### Requirement: CHAT-RECALL-01 — A question born in a channel comes back to that channel

A message that a trusted sender posts with `recall: { platform, channel, thread? }`
SHALL register that place as owed an answer (table `channel_recalls`). When the
turn of the chat ends, the last finished assistant message written after the
question SHALL be posted to that place through the command in
`TOPICS_RECALL_COMMAND` (empty by default: the feature is off), once. A post the
bridge refuses, or a turn that wrote no answer yet, SHALL leave the place owed
to the next turn end, and a restart SHALL NOT forget it.

#### Scenario: the answer goes back to the thread it was asked in

- **GIVEN** a question registered from a channel thread
- **WHEN** the chat's turn ends with an answer
- **THEN** the bridge command posts it to that channel and thread once, and the place is no longer owed
