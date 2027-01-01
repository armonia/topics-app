## ADDED Requirements

### Requirement: RUSTSRV-03 - The Rust front is off unless asked for, and losing it loses no turn

The Rust server SHALL NOT stand in front of Bun unless the setting or the
environment asks for it, and turning it off SHALL need no new install.

A front that is killed SHALL be replaced, by Bun when Bun started it and by the
next start of the front otherwise, and the turns in flight SHALL complete.

#### Scenario: nothing asked
- **GIVEN** no setting and no environment switch
- **WHEN** the server starts
- **THEN** Bun SHALL listen on the public port itself

#### Scenario: the front is killed in the middle of a turn
- **GIVEN** a turn streaming through the front
- **WHEN** the front process is killed and brought back
- **THEN** the service SHALL answer again and the whole turn SHALL be in the history

When Bun started the front and it never comes up, or keeps dying, Bun SHALL
serve every door the front was holding.

#### Scenario: the front does not stay up
- **GIVEN** the setting on and a front that never starts or dies each time
- **WHEN** the server gives it up
- **THEN** Bun SHALL answer on the public port and on the tunnel ports, and who
  enters from a tunnel SHALL NOT be the owner

The server SHALL report who answers on the public port and why, and the panel
SHALL show it beside the switch.

#### Scenario: the switch is on and Bun is answering
- **GIVEN** the setting on and a front that does not stay up
- **WHEN** the system status is read
- **THEN** it SHALL report that the front was given up, or that it never started

With the switch on, the front SHALL be a health subsystem and, when it is not
serving, a problem of the Health view that opens the switch. With the switch off
the health list SHALL be the same as without a front.

#### Scenario: a front that is not up, in health
- **GIVEN** the setting on and a front that never starts
- **WHEN** `/api/system/health` is read
- **THEN** it SHALL report `rust-front` in error

### Requirement: RUSTSRV-04 - The access gate decides the same on both servers

The access gate SHALL exist as a library without network, and it SHALL decide
host, origin, identity, guest, screen and node as the gate of the Bun server
does: the same verdict, refusal body, identity and side effects on every row of
one truth table.

The library SHALL NOT write the database. What the decision has to write SHALL be
returned to its caller, so that each table keeps one writer.

A guest SHALL NOT become a node by the name it gives itself, and a device
already marked as a node SHALL follow the guest rules while it belongs to a guest.

#### Scenario: a rule changes on one side
- **GIVEN** a gate that answers one row of the truth table differently
- **WHEN** the tests of the two sides run
- **THEN** that side SHALL turn red

#### Scenario: a guest that calls itself a Topics server
- **GIVEN** a paired guest
- **WHEN** it calls the run routes of a node with the user agent of a Topics server
- **THEN** it SHALL stay a guest

#### Scenario: a paired server that belongs to a guest
- **GIVEN** a device marked as a node whose person is a guest
- **WHEN** it calls the routes of a node
- **THEN** the guest rules SHALL decide it, on both servers

#### Scenario: a revocation while a socket is open
- **GIVEN** a paired device holding an open socket
- **WHEN** the device is revoked
- **THEN** the socket SHALL be closed and the next request SHALL be refused

#### Scenario: the gate is switched off
- **GIVEN** a front without the gate switched on
- **WHEN** a request arrives
- **THEN** the gate of the Bun server SHALL decide it

#### Scenario: a question of the front asked by a caller
- **GIVEN** a caller going through the front
- **WHEN** it asks what only the front may ask of Bun
- **THEN** it SHALL not be answered with it

### Requirement: RUSTSRV-07 - The port reaches main without refused trailers and keeps its own branch

The branch proposed to main SHALL carry the tree of the port without the commit
trailers main refuses, made without rewriting the branch of the port, and in a
repeatable way: the same commits give the same hashes, so later commits of the
port can be merged on top.

#### Scenario: more commits land on the port
- **GIVEN** a clean branch already made from the port
- **WHEN** the clean history is made again after new commits
- **THEN** the old commits SHALL have the same hashes as before

### Requirement: RUSTSRV-08 - A database copy is checked before it changes hands

The check of a database copy SHALL report a failed integrity check, text that is
not UTF-8, and every table or row that differs between two copies, storage class
included. It SHALL print no value and SHALL open the files read only.

#### Scenario: a cell holds bytes that are not UTF-8
- **GIVEN** a copy with one text cell that is not UTF-8
- **WHEN** the check runs
- **THEN** it SHALL name the table and the column and SHALL name no value

#### Scenario: two copies differ only by storage class
- **GIVEN** two copies where one number became text
- **WHEN** they are compared
- **THEN** the check SHALL count the row on both sides

### Requirement: RUSTSRV-11 - A release runs the Rust program built from its own sources

While the Rust server is on, a release SHALL be switched on only with the program
whose key (one hash over the git trees `native/`, `server-rs/` and
`server/db/migrations` of its commit) is its own. The program SHALL come from the
cache, or from a «Rust server» run started by a push to this repository in which
the jobs this machine needs are green (the build of its system, the tests on
Linux and the two contracts, whatever the other systems did), and SHALL be kept
past the expiry of the artifact. The release log SHALL name the job that is
missing. It SHALL never be compiled by the
release. While it is missing the release in service SHALL stay, the release log
SHALL say what is awaited, and the next round SHALL try again. The supervisor
SHALL start no program that says another key. The health answer SHALL give the
commit of the release and the commit the program was compiled from. With the Rust
server off a release SHALL behave as it did before. On a Mac with a signing
identity (`TOPICS_SERVER_SIGN_IDENTITY`, or the one of the installed Topics app)
every version SHALL carry the same signing requirement and run from the same path.

#### Scenario: a release that changes none of the three trees
- **WHEN** it is switched to
- **THEN** the program of the release in service SHALL be used and CI SHALL not be asked

#### Scenario: a release with a new key and a green run
- **WHEN** it is switched to
- **THEN** the program of that run SHALL be downloaded, kept and started

#### Scenario: the run is still going, red, or absent
- **WHEN** the release is switched to
- **THEN** `current` SHALL not move, no restart SHALL be asked for and the log SHALL name the run

#### Scenario: a program of another key is in the place of the right one
- **WHEN** the supervisor launches the server
- **THEN** it SHALL refuse the program, say both keys and start Bun

#### Scenario: a new version on a Mac with a signing identity
- **WHEN** its program is installed and started
- **THEN** it SHALL be signed once, after the download said the right key, and run from the path of the version before it

#### Scenario: a Mac without a signing identity, or one that cannot sign
- **WHEN** a program is installed and started
- **THEN** it SHALL stay as it was downloaded and run from the folder of its key

#### Scenario: the Rust server is off
- **WHEN** a release with a new key is switched to
- **THEN** it SHALL go live and nothing SHALL ask for a program

#### Scenario: another system is red or lost
- **GIVEN** a run whose Windows build failed or never started, and whose jobs for this machine are green
- **WHEN** the release is switched on
- **THEN** its program SHALL be taken and the release SHALL go live

#### Scenario: a job this machine needs is red
- **GIVEN** a run where the Linux tests, a contract or the build of this system failed
- **WHEN** the release is switched on
- **THEN** the release in service SHALL stay and the log SHALL name that job

### Requirement: RUSTSRV-17 - The shipped server keeps its debug symbols apart

A push build of the Rust server for Apple Silicon and for Linux SHALL keep the
function names and line tables of the program in an artifact of its own, apart
from the program, fetched only when a profile is read and never by the app. The
program SHALL carry none of them and SHALL not grow by more than 1%. The step
that sets them aside SHALL fail, in sight, when the identifier of the symbol file
is not the one of the program, and when the symbols name the home folder of anyone
but the CI runner. Symbols that fail SHALL NOT be uploaded, and SHALL never stop
the job nor the upload of a good program.

#### Scenario: a build and its symbols
- **WHEN** the symbols are set aside
- **THEN** their identifier SHALL be the one of the program and they SHALL name its functions

#### Scenario: symbols of another build
- **WHEN** the identifiers differ
- **THEN** the step SHALL exit non-zero
- **AND** the program SHALL be uploaded, without symbols

### Requirement: RUSTSRV-12 - A change to the Bun server comes with its twin in Rust

While Bun is the fallback server, a pull request and a merge group that change
production code under `server/` (tests, fixtures and migrations are not) and no
`.rs` file under `native/` or `server-rs/` SHALL fail, naming the files and the
Rust files that cite them, unless a commit of the range carries
`Bun-only: <reason>` on a line of its own. The merge queue SHALL run the two
contracts of the Rust server when a group changes `server/` or `shared/`, and
build no system for it beside them.

#### Scenario: a Bun change alone
- **WHEN** a pull request changes `server/services/x.ts` and no `.rs` file
- **THEN** the gate SHALL exit non-zero and name the file

#### Scenario: what Rust does not do
- **WHEN** a commit of that pull request says `Bun-only: the sidecar of the installed app`
- **THEN** the gate SHALL pass
