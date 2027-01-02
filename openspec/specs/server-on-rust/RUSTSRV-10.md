### Requirement: RUSTSRV-10 - A sentinel gives up on a program when a threshold is passed

While the server runs under the production supervisor, a process of its own
SHALL give up on its program (RUSTSRV-06), keep the reason and stop it when:
`healthz?query=1` is not 200 three times in a row, ten seconds apart; the server
says three different routes are not ported within the first hour of the program;
`PRAGMA integrity_check` is not `ok`; or the process ends twice in an hour
without having been asked.

Memory above 1400 MB, or CPU above 100% of a core, for 30 minutes SHALL be said
once for each such stretch, and SHALL NOT restart a server that answers nor give
up on its program.

A server that still answers SHALL be asked to stop once nothing is in flight. A
server that does not answer, or whose database is broken, SHALL be stopped at
once, with a kill when it ignores the request. With no previous program, a server
that still answers SHALL be left running, and the supervisor SHALL say so.

#### Scenario: a heavy server that answers
- **GIVEN** a server above a whole core for a day
- **WHEN** it answers every probe
- **THEN** it SHALL be said, and the server SHALL keep running on its program

#### Scenario: the server hangs
- **GIVEN** a server that stops answering and ignores the request to stop
- **WHEN** three probes in a row get no answer
- **THEN** its program SHALL be given up and the process SHALL be killed

A cross-origin preflight SHALL be answered as Bun answers it on every route, and
an `OPTIONS` request SHALL NOT count as a route not ported.

Only a route Bun serves SHALL count as not ported. The list of those routes SHALL
be generated from Bun's routers. What the reader of the routers cannot read in
full SHALL stay in the list in its widest form: the whole prefix of an address
taken to pieces, any method where the methods are not named. An address it cannot
read at all SHALL stop the generation. An address Bun does not know either SHALL get
the 404 of Bun and SHALL leave nothing for the sentinel to count.

#### Scenario: an agent asks for addresses nobody ever served
- **WHEN** three made-up `/api/` addresses are asked for
- **THEN** each SHALL get a 404, and the sentinel SHALL have nothing to count

#### Scenario: a route of Bun is left behind
- **WHEN** a request reaches a route Bun serves and no area of the Rust server claims
- **THEN** the server SHALL say it, and the sentinel SHALL count it

A server the boot check found healthy SHALL NOT get the boot window a second
time: three failed probes in a row count from the sentinel's first one. A server
never found healthy SHALL keep the whole window.

#### Scenario: a page asks before calling
- **WHEN** an `OPTIONS` request reaches a route, from the desktop shell or from another origin
- **THEN** the answer SHALL be the one of Bun, and the sentinel SHALL have nothing to count

#### Scenario: the server hangs right after it was found healthy
- **GIVEN** a Rust server the boot check has just found healthy
- **WHEN** it answers none of the sentinel's first three probes
- **THEN** its program SHALL be given up without waiting for the boot window

Work that waits (a sub-agent for its turn, a write, a command) SHALL NOT keep
the async threads of the Rust server: `healthz` SHALL answer while it waits. When
those threads give no sign of life for 15 seconds, a thread outside them SHALL
write on stderr how many tasks are alive and which blocking work is open, where
it began and since when.

#### Scenario: sub-agents wait for each other
- **GIVEN** a sub-agent that holds the turn of the sub-agents and waits
- **WHEN** as many others as the async threads ask for that turn
- **THEN** the server SHALL still run every other task

#### Scenario: the server stops answering
- **WHEN** all the async threads are taken for more than 15 seconds
- **THEN** stderr SHALL name the blocking work that is open

Two pieces of work of the Rust server SHALL NOT wait for each other without an
end. Who holds the writer of the database, the turn of the sub-agents, the state
of the freezer or the place of a project in the worktree queue SHALL NOT ask the
dispatcher and wait for ever. Who holds the writer SHALL always find a reader. A
write asked from inside another write of the same database SHALL be refused at
once, with the lines of both. A question about a card that gets no answer in time SHALL count the card as at
work, and its folder SHALL stay.

#### Scenario: a sub-agent starts while the dispatcher wakes a chat
- **GIVEN** a dispatcher that waits for the turn of the sub-agents
- **WHEN** a sub-agent asks to start
- **THEN** both SHALL go on

#### Scenario: a closed card is cleaned up while the dispatcher is busy
- **GIVEN** a dispatcher that does not answer
- **WHEN** the cleanup asks whether the agent of the card is still at work
- **THEN** the question SHALL end within its limit and the folder SHALL stay

#### Scenario: every reader waits to write
- **GIVEN** all the readers of the database held by work that waits for the writer
- **WHEN** the work that holds the writer asks for a reader
- **THEN** it SHALL get one, and every other work SHALL go on

#### Scenario: a write is asked from inside a write
- **GIVEN** a write that holds the writer of a database
- **WHEN** its own work asks for another write of the same database
- **THEN** the inner write SHALL be refused at once, and the outer one SHALL go on

When the Rust server stops, the writes already asked of the database SHALL end before
the process does, also those in line behind another one, for at most five seconds all
together. Past that the log SHALL say how many are left and where each was asked. A
write asked while the server waits SHALL NOT make it wait longer. The last checkpoint
SHALL NOT wait for a reader and SHALL NOT stop a write: what a reader keeps in the
write-ahead log stays there, and the next start recovers it.

#### Scenario: the server stops with writes in line
- **GIVEN** a write underway and others in line behind it
- **WHEN** the server is asked to stop
- **THEN** all of them SHALL be in the database when the process ends

#### Scenario: a write does not end while the server stops
- **GIVEN** a write that never ends
- **WHEN** the server is asked to stop
- **THEN** it SHALL stop after the limit, and the log SHALL name that write

#### Scenario: a replication reads while the server stops
- **GIVEN** a program that keeps a read of the database open
- **WHEN** the server closes the database
- **THEN** it SHALL close at once, without stopping the other writes

A card put to wait, the restore points of a chat, a new checkpoint and the plan of
a restore SHALL NOT hold a connection to the database while git works: each SHALL
read, let the connection go, ask git, and only then write what it has to. A card
that somebody moved, or took from its agent, while git answered SHALL stay as they
left it. For a card that changed chat git SHALL be asked again. A rollback and a
restore SHALL hold the writer while they change files, so that no turn starts
under them.

#### Scenario: git is slow
- **GIVEN** a repository whose git takes seconds
- **WHEN** a card that works there is put to wait, or its checkpoints are asked for
- **THEN** every other read and write SHALL go on without waiting for that git

#### Scenario: a person moves the card while git is slow
- **GIVEN** a card an agent is putting to wait, whose git has not answered yet
- **WHEN** a person moves it to review
- **THEN** it SHALL stay in review

#### Scenario: a person takes the card while git is slow
- **GIVEN** a card an agent is putting to wait, whose git has not answered yet
- **WHEN** a person takes it in hand
- **THEN** it SHALL keep its status and its chat, a mail wait asked for it SHALL be withdrawn, and the agent SHALL be told that the card is not waiting

#### Scenario: a card is archived while git is slow
- **GIVEN** a card an agent is putting to wait, whose git has not answered yet
- **WHEN** the card is archived
- **THEN** it SHALL NOT be put to wait

#### Scenario: the mail comes while git is slow
- **GIVEN** a card an agent is putting to wait for a mail, whose git has not answered yet
- **WHEN** the mail comes, or the wait is withdrawn
- **THEN** the card SHALL NOT be parked on that wait, and the agent SHALL be told that the mail came, or that the wait is over

#### Scenario: a known folder is resolved while the writer is busy
- **GIVEN** a folder whose project row exists, archived or not, and a long write in progress
- **WHEN** its board is resolved for dispatch
- **THEN** the project SHALL be returned before that write ends, and nothing SHALL be logged about registering it
