#!/usr/bin/env bun
/**
 * scripts/check-identifier-language.ts — fail the build when a NEW identifier
 * is not an English word.
 *
 * WHY IT EXISTS, and why `check:comment-language` could never have done it.
 * That gate reads COMMENTS, by construction: it says so on its first line, and
 * an identifier is invisible to it. On 2026-08-21 four new names went in over
 * one evening — `sostituisce`, `annunciaRipresa`, `NOTA_SESSIONE_MORTA`,  allow-italian: the Italian names ARE the subject
 * `PREFISSO_NOTA_ANTEPRIMA` — through every gate, green all the way.  allow-italian: the Italian names ARE the subject
 *
 * The obvious repair would have been the worst outcome available. That gate
 * recognises Italian by matching a list of 85 stopwords, and six of the eight
 * tokens in those four names are not on it. Extended as-is to identifiers, it
 * would have passed all four and gone on reporting success: a blind gate, which
 * this repo has already paid for once (a `-S`-only history check that read
 * clean while fifteen commit messages carried the names in the open).
 *
 * SO THE QUESTION IS INVERTED. Not "is this word Italian?", which needs a
 * dictionary we do not have and a list that rots, but "is this word ENGLISH?",
 * which is a 235,976-entry file already on the machine. `replaces` is in it,
 * `sostituisce` is not, and nothing has to be kept up to date for that to stay
 * true.
 *
 * A RATCHET, born green. The codebase already carries plenty of Italian names
 * (`motivoDaRisposta`, `chiaveErroreAuth`, `verdetto-turno-interrotto.ts`) and  allow-italian: the Italian names ARE the subject
 * rewriting them today is not this gate's job: `identifier-language-baseline.json`
 * records the count per file, and the count may only go DOWN. Adding the 86th
 * fails; removing one and rerunning `--update-baseline` locks in the gain.
 *
 * WHERE IT IS BLIND, said out loud rather than discovered later:
 *   - No dictionary on the machine ⇒ it cannot judge, and it now exits NON-ZERO
 *     instead of exiting 0 with a line nobody reads. It shipped the other way
 *     and the other way was measured: `ubuntu-latest` carries no
 *     `/usr/share/dict/words`, so from the day this gate was added until
 *     2026-08-27 every CI run printed "skipping" and passed. The gate sat in the
 *     static row looking like coverage and judged nothing, while the same gate
 *     went red on a developer's Mac: green where nobody looks, red where
 *     somebody does, which teaches people to ignore it. CI installs the word
 *     list now (`apt-get install -y wamerican`, about a second) and a machine
 *     without one is told what to install rather than waved through.
 *   - It reads DECLARATIONS, not every occurrence: a name is introduced once and
 *     that is the moment worth catching.
 *   - Invented English (`dedupe`, `stringify`) is not in a dictionary either.
 *     That is what `PROJECT_WORDS` is for, and adding to it is a deliberate act
 *     with a diff, not a silent pass.
 *
 *   bun run scripts/check-identifier-language.ts
 *   bun run scripts/check-identifier-language.ts --update-baseline
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BASELINE = join(ROOT, "scripts", "identifier-language-baseline.json");
/**
 * `IDENTIFIER_LANGUAGE_DICT` pins the word list: it is how the tests drive the
 * two outcomes (a real list, a path that does not exist) without depending on
 * what the machine happens to carry, and how a machine with the dictionary
 * somewhere else says so instead of being told it is broken.
 */
const DICTS = process.env.IDENTIFIER_LANGUAGE_DICT
  ? [process.env.IDENTIFIER_LANGUAGE_DICT]
  : [
      // THE LIST TRAVELS WITH THE REPO, and that is the whole point. Measured on
      // 2026-08-27: with the system list, `ubuntu-latest` (wamerican) flagged
      // 1.144 names that macOS's list knows — `rect` among them — so the same
      // commit was green on a developer's machine and red in CI. A gate whose
      // verdict depends on which operating system read it is not a gate: it
      // measures the box, not the code. This file is macOS's `words` (the
      // public-domain Webster list, 235.976 entries), and it is now the ONLY
      // answer on every machine.
      join(import.meta.dir, "english-words.txt"),
      "/usr/share/dict/words",
      "/usr/dict/words",
      "/usr/share/dict/american-english",
    ];

const ROOTS = ["client/src", "runtime", "shared", "scripts", "tests"];

/**
 * Words this project uses that no dictionary carries: coinages, abbreviations,
 * product nouns, and the vocabulary of the tools it is built on. Every entry is
 * a decision someone made in a diff, which is the point: the gate never widens
 * itself.
 */
export const PROJECT_WORDS = new Set([
  // nsis: the name of the Windows installer the update trial runs.
  "nsis",
  // Invented product names of the sample programs in the UI preview.
  "comunepro", "visurepro", "pagapro",
  // addon: the native Node library Topics loads (`server/lib/native-addon.ts`).
  "addon",
  // glibc: the C library of Linux, whose version the packaged programs ask for.
  "glibc",
  // releasing: present participle of "release"; the dictionary has only the stem spelled with its "e".
  "releasing",
  // getpgid: the POSIX call for the process group of a pid (`server/lib/process-group.ts`).
  "getpgid",
  // codesign: the macOS tool that signs the Rust server (`scripts/lib/server-program-signature.ts`).
  "codesign",
  // woken: past participle of "wake", the turn the CLI opens on its own (`server/providers/claude/woken-turn.ts`).
  "woken",
  // EBML, moov: the header of a Matroska/WebM file and the index box of an MP4 (`server/lib/clip-shape.ts`).
  "ebml",
  "moov",
  // breadcrumb: the trail of levels before a name (`client/src/components/Shared/BreadcrumbTrail.tsx`, LAYOUT-TITLE-02).
  "breadcrumb",
  // began: past tense of "begin", which the list lacks (`server/services/machine-heat.test.ts`).
  "began",
  // heaviest: the process that weighs most on the computer (`server/services/machine-heat.ts`).
  "heaviest",
  // unversioned: the open cards no version holds (`client/src/components/Board/goals.ts`).
  "unversioned",
  // hobbies: plural of "hobby", the projects paused first when the computer is hot (`server/boot/machine-heat-wiring.ts`).
  "hobbies",
  // pausable: a command that survives being stopped and continued (`server/services/machine-heat.ts`).
  "pausable",
  // datagram: one message of a unix or UDP datagram socket (`scripts/lib/primary-watchdog.ts`, sd_notify).
  "datagram",
  // policies: plural of "policy", the permission policy of many chats at once (`server/lib/permission-policy.ts`).
  "policies",
  // bsize: the block-size field of the OS statfs answer, read to turn free blocks into GB (`scripts/lib/git/worktree-disk.ts`, MACHINE-36).
  "bsize",
  // fullest: the worktree volume with the least free space, the one the node disk floor reads (`scripts/lib/git/worktree-disk.ts`, MACHINE-36).
  "fullest",
  // brotli: the HTTP compression format (`Content-Encoding: br`) the JSON answers use (`server/lib/compress-json.ts`, WIRE-02).
  "brotli",
  // cgroup: Linux control group v2, whose memory headroom caps what the primary on a Linux server reads as available (`server/lib/available-memory.ts`, MACHINE-25).
  "cgroup",
  // meminfo: Linux /proc/meminfo, where the primary on a Linux server reads its own available memory (`server/services/dispatch-capacity.ts`, MACHINE-25).
  "meminfo",
  // mailwatch: the name of the legacy mail watcher script whose importance classes become rules (`mail/rules/mailwatch-classes.ts`, change posta-in-tempo-reale step 7).
  "mailwatch",
  // boottime: Linux CLOCK_BOOTTIME, the clock that counts suspend, which the primary lease measures on (`server/lib/primary-lease-clocks.ts`, MACHINE-26).
  "boottime",
  // daticert: the provider's statement file inside a PEC envelope (`daticert.xml`), named in `server/mail/inbox/pec-verify.ts`.
  // daticert: the provider's statement file inside a PEC envelope (`daticert.xml`), named in `scripts/mail-adapters/pec-verify.ts`.
  "daticert",
  // etag: the HTTP entity tag header, cached for conditional GitHub reads (`server/services/ci-evidence.ts`).
  "etag",
  // firefox: the browser engine, named where the WebSocket compression differs per engine (`server/lib/ws-compression.test.ts`).
  "firefox",
  // offload: the command and folder that run work sent from one machine to another (card 97876446).
  "offload",
  // resync: the standard networking short form of "resynchronize", the catch-up phase after a reconnect (`client/src/lib/connectionProgress.ts`, CONNECTION-PROGRESS-01).
  "resync",
  // meminfo, swapins: /proc/meminfo and the kernel swap-in counter, read by the memory history (`server/lib/memory-history.ts`, card 83439716).
  "meminfo",
  "swapins",
  // plist, pmset: the macOS property-list format of LaunchAgents and its power-management CLI (`server/lib/machine-health-probes.ts`, `server/services/power-schedule.ts`).
  "plist",
  "pmset",
  // sigterm, uid: the POSIX termination signal and user id, read by the health probes and the process reaper (`server/lib/process-reaper.ts`).
  "sigterm",
  "uid",
  // fseventsd: the macOS file-events daemon whose recorder alarm trims the agent seats (card c20661ce).
  "fseventsd",
  // nfd: Unicode Normalization Form D, the decomposed form a file name takes on macOS (`scripts/lib/primary-switch-files-citations.test.ts`).
  "nfd",
  // longest: a plain English superlative the dictionary lacks (`longestExistingFile` in `scripts/lib/primary-switch-files.ts`).
  "longest",
  // ndjson: newline-delimited JSON, the streaming format of the readable-view route (`server/routes/readable-view.ts`); the dictionary lacks it.
  "ndjson",
  // prefs: the everyday short form of "preferences" in a state module name (`client/src/state/readableViewPrefs.ts`, card db3c451c).
  "prefs",
  // ubuntu, aws, pem: product and format names used as test fixture identifiers
  // (`server/lib/machine-security-ssh.test.ts`, `server/lib/secret-redaction.test.ts`).
  "ubuntu", "aws", "pem",
  // litestream: the SQLite replication tool the primary claim restores from (`primary-claim-litestream.test.ts`); a product name, not a word.
  "litestream",
  // plaintext: the cryptography term for unencrypted data (`scripts/probe-claim-loss.ts` checks the replica never holds it); the dictionary lacks it.
  "plaintext",
  // gws: the Google Workspace CLI the reference Gmail mailbox adapter calls (`scripts/mail-adapters/lib/gmail-adapter.ts`); it is a command name, not a word.
  "gws",
  // unsubscribe: the name every subscribe/unsubscribe pair in the client stores uses (`client/src/lib/keyedListeners.ts`); the dictionary lacks it.
  "unsubscribe",
  // symlink: the filesystem term for a symbolic link (`server/services/worktree-root-gc.ts` tells a linked checkout from a folder); the dictionary lacks it.
  "symlink",
  // submodule, submodules: the git term for a nested repository (`server/services/worktree-relocate.ts` refuses to move a checkout that has them initialized).
  "submodule", "submodules",
  // ufw, netstat, softwareupdate, xprotect, powershell, gocryptfs, autopatch, tcp: the names of the OS tools and
  // services the machine security probes read (`server/lib/machine-security.ts`, `server/lib/machine-exposure.ts`).
  "ufw", "netstat", "softwareupdate", "xprotect", "powershell", "gocryptfs", "autopatch", "tcp",
  // iptables, nft: the Linux kernel firewall tools the same probe reads when ufw is off (`iptablesBlocksInput`, `nftBlocksInput`).
  "iptables", "nft",
  // openspec: the spec tool and the repo folder of the same name (`openspec/`), counted apart by `tests/unit/no-instance-strings.test.ts`.
  "openspec",
  // requeue: putting a task back in `todo` for the dispatcher to claim fresh
  // (`server/services/task-dispatcher.ts`, `server/routes/tasks-board.ts`) —
  // the project's own word for it, already used as a parameter name project-wide.
  "requeue",
  // cancelled: the exact value of GitHub's run `conclusion` field, so it cannot be renamed to the American spelling (`server/services/ci-supersede.ts`).
  "cancelled",
  // countdown: plain English the dictionary lacks, the time left on a card (card 791984dc).
  "countdown",
  // popup: plain English the dictionary lacks, the OAuth login window `tests/unit/oauth-popup-keeps-opener.test.ts` reads the shape of.
  "popup",
  // hang: plain English the dictionary lacks, a node that answers the TCP handshake and never the
  // request behind it (`hangBreaker` in `server/services/task-dispatcher-remote-node.ts`).
  "hang",
  // earlier, remeasurable: plain English the dictionary lacks, in the CI phase of the board (`supersedeEarlierRounds` in `server/services/ci-supersede.ts`,
  // `ciRemeasurable` in `server/services/ci-evidence.ts`: a run with no verdict that is measured again).
  "earlier", "remeasurable",
  // stdin, oneshot: the standard input stream of a spawned CLI, and the one-shot `complete()` path of the Claude
  // provider, which spawns the CLI once per completion (`server/providers/claude/cli-launch.ts`).
  "stdin", "oneshot",
  // hetzner, uptime, reboot: the hosting provider the first machine adapter talks to, and two terms of server operations (`server/services/machine-providers.ts`, card 672744e2).
  "hetzner", "uptime", "reboot",
  // UI layer (card e12b765a): plain English the dictionary lacks, and the names of the example organization's documents.
  "queries", "ups", "padded", "satisfies", "closing", "busiest", "typing", "properties",
  // consorzio, dlgs, libro: Italian terms of the example data (a consortium, a legislative decree, a book) in `client/src/ui/fixtures/pontesempio-org/`.
  "consorzio", "dlgs", "libro",
  // openssl: the binary that builds the local CA of the external-sessions proxy (`server/services/external-proxy-ca.ts`).
  "openssl",
  // pem, aws: the key file format and the cloud whose token prefix the secret mask recognises (`server/lib/secret-redaction.ts`);
  // ubuntu: the distribution of the fixture server the read-only SSH probe reads (`server/lib/machine-security-ssh.test.ts`).
  "pem", "aws", "ubuntu",
  // callee: the person a call on behalf rings, a field of the voice bridge protocol (`server/services/voice-call/prompts.ts`).
  "callee",
  // tps: tokens per second, the unit the sessions' speed is stated in (`server/services/session-consumption.ts`, `client/src/lib/sessionConsumption.ts`).
  "tps",
  // readout: what one machine reports about itself (its processes, its sleep
  // countdown) for the load screen, `server/lib/machine-readout.ts`.
  "readout",
  // gpu: the graphics card the e2e browser can render on (`tests/e2e/helpers/remote-gpu.ts`).
  "gpu",
  // automation: a scheduled job of the usage hub (cron, launchd, workflow), the
  // hub's own word for its jobs page; `client/src/lib/hubSystem.ts` reads its summary.
  "automation",
  // email: a commit author's address, the subject of `server/services/land-attribution-gate.ts`.
  "email",
  // crlf: the Windows line ending (carriage return + line feed), the subject of `scripts/check-eol.ts`.
  "crlf",
  // rehype: the HTML-tree stage of the markdown pipeline (react-markdown's
  // `rehypePlugins`, rehype-katex); the live-text fade is a rehype plugin, `client/src/lib/streamFade.ts`.
  "rehype",
  // `inbox` is what the design names the «To look at» panel (notifications-
  // redesign, design section 9): one list of the subjects that want a look,
  // with the dictionary meaning of the word. `lucide` is the icon library the
  // UI draws every glyph with; its type `LucideIcon` has no other name
  // (2026-10-04, `components/Sidebar/Inbox.tsx`).
  "inbox", "lucide", "handoff", // handoff: the English word, `providers/handoff.ts` (MP-HANDOFF-01)
  // `tailwind` is the name of the framework this client's classes come from,
  // and the constant that lists ITS font-size steps (the ones the type scale
  // switches off) has to name it to be understood. `scanned` is a regular past
  // participle the dictionary does not carry, next to `emitted`, `supplied` and
  // `verified`; the other gates in this folder already count files with it.
  "tailwind", "scanned", "offsite", "workflow", // plain English the word list lacks: backup-offsite.ts, the CI workflow folder
  // The shell's own vocabulary, which `server/lib/command-redirect.ts` has to
  // name to read a command line the way zsh does (chat-live-work, 07/10): a
  // heredoc, a backtick, a subshell, and the tokens the line is cut into.
  "heredoc", "heredocs", "backtick", "subshells", "tokenize",
  // The terminal's own vocabulary: ANSI escape sequences, and SGR (Select
  // Graphic Rendition, ECMA-48), the one that sets colours and styles. The
  // output of a command run from the chat is parsed by those names and has no
  // other honest ones (2026-10-01, `components/Chat/ansiSpans.ts`).
  "ansi", "sgr", "tmux", "tty", "ttys", "pre",
  // `reparent` is the tree operation of moving a node's children under its own
  // parent: the dedupe script does exactly that before deleting a copy.
  "reparent",
  // What the Codex CLI calls the JSONL file each thread writes under
  // `~/.codex/sessions` (`rollout-<time>-<id>.jsonl`), and what
  // `server/lib/codex-session.ts` already reads it as: a name for that file has
  // no other honest word (2026-09-28, sub-agent patches read back from it).
  "rollout",
  // `colliding`: the present participle, same case as `scanned` above — the
  // dictionary carries the verb and not this form. It names the typography
  // gate's rule about two `--text-*` namespaces landing on one name.
  "colliding",
  // The steps under a card. It is an Italian dictionary word (a loanword), and
  // it is also what this project calls the thing everywhere: `subtaskCount`'s
  // UI, `Card.tsx`'s `const checklist = children`, the `checklist_frozen` queue
  // reason. A variable holding those rows has no other honest name
  // (2026-09-12, `components/Board/checklistWindow.ts`).
  "checklist",
  // The HTML element. `<iframe>` is its name in the platform, in the DOM API
  // (`HTMLIFrameElement`) and in this project's own `data-testid`
  // ("browser-iframe"), so a variable holding one has no other honest name
  // (2026-09-12, `components/Browser/hostedIframe.ts`).
  "iframe",
  "iframes",
  // `screencast` is the name of the DevTools Protocol feature the remote
  // browser pane streams with: the methods are literally `Page.startScreencast`,
  // `Page.stopScreencast`, `Page.screencastFrameAck` and the event is
  // `Page.screencastFrame`. A type or a variable holding one of those payloads
  // has no other honest name, and the baseline already grandfathered two of them
  // (`ScreencastOnFrame`, `screencastSessions`) rather than face the question.
  // Naming it here retires that debt instead of extending it
  // (2026-09-19, `server/browser-cdp-surface.ts`).
  "screencast",
  // `ipv`: the prefix of the two internet protocol versions, as every RFC, the
  // Node API (`net.isIPv4`) and this project's own `isPrivateIpv4` already
  // spell it. A guard that tells the two apart has no other honest name
  // (2026-09-14, `server/lib/private-endpoint-url.ts`).
  "ipv",
  // `mapped`: the regular past participle, same case as `scanned` above. It
  // names the IPv4 address carried inside an IPv6 one, which the RFC itself
  // calls "IPv4-mapped".
  "mapped",
  // `slugify`: turning a label into a URL-safe slug. The verb is the name of
  // the operation across the web toolchain, and `slug` is already the word
  // this project uses for the result.
  "slugify",
  // The name of the DOM-recording library the co-browse path is built on
  // (`rrweb`, `rrweb-player`, its `Replayer`, its event types). It is already
  // the vocabulary here - the mock harness replays an "rrweb burst", the
  // fixture is `rrweb-sample.json` - and a name that reads the event shape
  // that library defines has no other honest spelling: `viewportFromRrwebEvent`
  // says which events it knows, `viewportFromRecorderEvent` would not
  // (2026-09-14, `client/src/lib/browserFit.ts`).
  "rrweb",
  // Another dictionary hole, same shape as `screencast` above: `browser_screenshot`
  // is the MCP tool's own name, and `SCREENSHOT_MEDIA_TYPE`/`inlineScreenshot`
  // name the thing it produces. The baseline already grandfathered
  // `screenshotImg` (`browser-screenshot-file.test.ts`) rather than face this
  // (2026-09-27, `server/providers/native/topics-tools.ts`).
  "screenshot",
  // The opposite of zooming a cell, and this app's own name for it: the menu
  // entry is `tab.menu.unzoom` and the control is `tab-menu-unzoom`, so the
  // word is already in the product before it is in a variable (2026-09-11,
  // `pane-zoom`). "Zoom out" would be a different thing — it is the browser's
  // page scale, which this app also has.
  "unzoom",
  // The platform's own name for an embedded browser view: Tauri's `Webview`,
  // WebView2, and the `webviews` rows of the shell's `perf_metrics` payload
  // (`WebviewUsage` in lib.rs). A row of that list has no other honest name
  // (2026-09-15, `client/src/lib/shell/heavyPanes.ts`).
  "webview",
  // `vm_stat` calls a page written out to swap a "swapout", one word: the rate
  // of those is how a Mac says it has started paying for memory it does not
  // have (2026-09-11, `dispatch-capacity.ts`).
  "swapout",
  // `rss` is what every tool this project reads memory from calls the number:
  // `ps -o rss`, `process.memoryUsage().rss`, Activity Monitor. It is already
  // the vocabulary here - 60 bare uses plus `rssKB`, `rssMb`, `shellRssTitle`,
  // `memRssTitle` - and the baseline carries those because they predate the
  // gate. A new file spelling it the same way was being refused for saying the
  // same word (`sawRss`, `fleet-summary.ts`, card 8871fa6c), and the only
  // alternative, `sawResidentSetSize`, is longer and matches nothing anybody
  // greps for (2026-09-11).
  "rss",
  // Another dictionary hole: the 1934 list only carries "catalogue", not the
  // American spelling this codebase already uses elsewhere (2026-09-10).
  "catalog",
  // The macOS credential store, and the plural the dictionary lacks (2026-09-03).
  "keychain", "retries", "emitted", "mkdir", "textarea",
  "img", "lightbox", "zoomable", "dist", "subroutes", "timeline", "supplied", "fmt",
  // Another dictionary hole: `clipboard` is plain English in 2026 and the 1934
  // list does not carry it. It reaches identifiers through the DOM itself
  // (`navigator.clipboard`, `ClipboardEvent`), so renaming around it would make
  // the code read worse than the platform it calls.
  "clipboard",
  // `submenu` is the name of the thing itself: a menu level opening beside its
  // row (`SubmenuItem`, on the shared `Menu` primitive). The 1934 list does not
  // carry it, and every UI toolkit in use does: renaming it "nested menu item"
  // would make the component harder to find than the concept it implements.
  "submenu",
  // `ddl` is what the SQL standard calls the half of itself that creates
  // tables, and it is how the test schemas of this repo are already named
  // (`TASKS_DDL`, `APP_SETTINGS_DDL`). Spelling it out in an identifier would
  // be longer and less recognisable than the acronym everybody reads.
  "ddl",
  // Same hole, five more: `online` and `primaries` are everyday English, `fps`
  // and `perf` are the units this codebase measures in, and `strongest` is a
  // regular superlative the 1934 list simply does not carry.
  "online", "primaries", "fps", "perf", "strongest",
  // `cookie` is how the HTTP header, the browser API and RFC 6265 all name the
  // thing: the device token this machine holds for a node travels as one, and
  // an identifier that called it anything else would stop matching the header
  // it reads. `scp` is git's own short remote syntax (`git@host:owner/repo`),
  // the shape the node comparison has to recognise.
  "cookie", "scp",
  // `encoding` is the word the HTTP headers themselves use (`Accept-Encoding`,
  // `Content-Encoding`, RFC 9110 8.4): the constant that holds the order in
  // which the server prefers them cannot be named after anything else without
  // losing the header it describes. The 1934 list carries `encode`, not this.
  "encoding",
  // `ics` is the name of the format itself: the file extension of an iCalendar
  // feed (RFC 5545) and what every calendar provider calls the address it
  // publishes. The reader of that format (`parseIcs`, `IcsEvent`) is named
  // after it; spelling it "iCalendar" in identifiers would stop matching the
  // `.ics` the URL ends with. `exdate` is one of that RFC's property names,
  // quoted as such in a fixture.
  "ics", "exdate",
  // Another regular past participle the 1934 list does not carry, next to
  // `emitted` and `supplied` above. It names what `git bundle verify` answered
  // before the branch of a node is planted here, and the verb is git's own.
  "verified",
  // `untyped` is the word the wire contract itself uses: a tool call whose
  // `detail` the server could not type (absent, or `type: 'unknown'`) is the
  // one case where the history payload still ships its `args`. The rule is
  // written in those terms in `shared/lean-tool-call.ts`, so the fixture that
  // gates it reads the same way.
  "untyped",
  // The other half of `online`: the browser event is literally named
  // `offline` (`window.addEventListener('offline', …)`), and a handler for it
  // is called after the event it handles.
  "offline",
  // `upsert` is the database verb (insert-or-update) SQLite itself documents;
  // the 1934 list predates it. `reusable` is a regular adjective the list lacks.
  "upsert", "reusable",
  // `scroller` is what this codebase calls the scrolling element of a list
  // (`scrollerEl`, `scrollerRef` in MessageList predate the gate); the list
  // stops at `scroll`.
  "scroller",
  // The two standard streams and the folder every codebase has: three cards
  // bounced on them in one afternoon (06/09/2026), each adding the same words
  // on its own branch.
  "stderr", "stdout", "utils",
  // Two Unix tools, named as identifiers in server/lib/low-priority.ts
  // (`RENICE_BIN`, `TASKPOLICY_BIN`): the binaries this machine has, not words.
  "renice", "taskpolicy", "sysctl",
  // Same family (card 7f4d8f32): `pgrep` is the binary that lists a process
  // tree, and `qos` is the macOS scheduling class the shared Chromium is
  // toggled in and out of. Both name a thing the OS calls exactly that.
  "pgrep", "qos",
  // The name of the tool this codebase shells out to for every audio
  // conversion. A variable holding its path can only be called this: any
  // synonym would hide which binary is being run.
  "ffmpeg",
  // Three names of things, not jargon: `changelog` is the page this app links
  // to and the file it renders, `github` and `blog` are the two profile fields
  // GitHub's own API returns under those exact keys. A URL built from one of
  // them can only be named after it.
  "changelog", "github", "blog",
  // Same hole again (2026-09-04): `coordinator` names the global Kanban
  // coordinator throughout the orchestrator feature, and `denied` is the
  // past participle the list stops short of.
  "coordinator", "denied",
  // Same hole, third time (2026-09-05, merging the coordinator onto main).
  // `lookalike` is the fixture that names a Topic built to RESEMBLE the
  // coordinator without being registered as one, which is the whole point of
  // those tests, and `omitted` is the past participle the 1934 list stops
  // short of while carrying `omit`.
  "lookalike", "omitted",
  // A dictionary hole, not jargon. `/usr/share/dict/words` is a 1934 legacy and
  // does not carry words today's English uses without thinking: `entries`
  // (Object.entries) is as English as `entry`, which it does carry. Same for
  // `database`, and `svc` is this repository's own abbreviation for a service
  // instance - it appears in a dozen test files that predate this gate.
  "entries", "database", "svc",
  // The same 1934 hole, from the web platform this time. `href` is the name of
  // an HTML attribute (renaming it would make the code stop matching the thing
  // it parses), and `entities` is the plural of `entity` exactly as `entries` is
  // of `entry`: both reach identifiers through the markup they read.
  "href", "entities",
  // Three names git itself uses, read verbatim from its own flags and output in
  // `server/lib/topic-changes.ts`: `numstat` is `git diff --numstat`, `pathspec`
  // is git's own word for the path filter, `stat` is `--stat`. Renaming them
  // would put a gap between the code and the command it parses.
  "numstat", "pathspec", "stat", "wal",
  // `affordance` is design vocabulary this repository already speaks - the
  // file `tests/e2e/chat-affordances-audit.spec.ts` predates the gate - and no
  // 1934 word list carries it. There is no English word to rename it to that
  // means the same thing: "control" and "handle" both say less.
  "affordance", "affordances",
  // Three dictionary holes of the same kind, all of them already this
  // repository's own vocabulary before the names that tripped on them existed:
  // `automerge` names the service in `server/services/task-automerge.ts`,
  // `tsc` is the TypeScript compiler binary invoked from `package.json`, and
  // `readme` is the file every repository has. None of them is a word to
  // translate: renaming would make the code say something less true.
  "automerge", "tsc", "readme",
  // Two more holes of the same 1934 kind, both plain English in code today.
  // `oldest` is the regular superlative of `old` (the list carries `old` and
  // `older`, then stops), and `donut` names the shape the loading glyph draws —
  // the mask in `StreamingIndicator.tsx` IS a donut, and "torus" would say it
  // to nobody who has to read that file.
  "oldest", "donut",
  // The same hole again: the list carries `skip` and `skippable` and then
  // stops, so the past participle every codebase uses for "we did not do this
  // one" is missing. It names a field on the checkpoint restore wire, where
  // the paths left alone are reported rather than silently dropped, and no
  // synonym says it: "omitted" is what you do to a detail, "skipped" is what
  // you do to a step you decided not to take.
  "skipped",
  // `ttl` is time-to-live, the standard name for "how long this stays alive"
  // in caching and networking, and it is already this repository's own word:
  // `HANDOFF_TTL_MS` in `composerHandoff.ts` and `IN_APP_BANNER_TTL_MS` in
  // `inAppBanner.ts` both predate the gate. Only the SCREAMING_CASE spelling
  // got through, because the splitter never saw the acronym on its own; the
  // camelCase `ttlMs` did, and there is no English word to rename it to that
  // would say the same thing.
  "listbox", // ARIA role name, not a word any dictionary carries
  "ttl",
  // Another dictionary hole of the same kind: `destructure` is how every
  // JavaScript programmer says it and no 1934 word list carries it. It appears
  // in `state-dir-single-door.test.ts`, where the whole point of the constant is
  // to name the SHAPE of a read the gate must catch.
  "destructure",
  "uninstall", // plain English the Webster list predates; `hooks:uninstall`, `uninstallFakeWindow`
  "glob", "globs", // the file-pattern term (`SERIAL_GLOBS`), older than any dictionary that would carry it
  // Same hole again: `exec` is how every programmer says "execute" (exec,
  // execSync, execve) and the 1934 list has none of them. It arrived with
  // `onToolExecStart`, the signal that tells a tool ANNOUNCED apart from a
  // tool RUNNING.
  "exec", "executing",
  // The vocabulary of git and POSIX, read straight off the commands this
  // repository runs: `git diff --numstat` is parsed in `git-numstat.ts`,
  // `pathspec` is git's own name for the path filter passed to it, and `stat`
  // is the system call every file-size read goes through. Renaming any of them
  // would make the code stop naming the thing it calls.
  "numstat", "pathspec", "stat",
  // `dialog` is the ARIA role (`getByRole("dialog")`) and the DOM element
  // (`<dialog>`), so the name has to match the platform it queries, and
  // `lifecycle` is the standard word for the mount/unmount arc - it already
  // names `useTerminalLifecycle.ts`. Neither is in the 1934 list.
  "dialog", "lifecycle",
  // The boundary this repository defends and the directory it defends it
  // against. `allowlist` is the word every comment in
  // `services/known-project-dirs.ts` already uses for the set of project
  // directories a client path is judged against, and `ssh` names the folder
  // (`~/.ssh`) the gate exists to keep out: a fixture called anything else
  // would stop naming the case it reproduces.
  "allowlist", "ssh",
  // The vocabulary of GitHub's merge queue, read off its own API: a PR is
  // enqueued and dequeued (`enqueuePullRequest`, the `dequeue` event), and the
  // queue is driven through its GraphQL endpoint. The 1934 list carries none.
  "dequeue", "dequeued", "dequeues", "requeue", "requeues", "requeued", "graphql",

  // the product and its parts. "org" is the schema's own word, not an
  // abbreviation someone chose in passing: the tables are `orgs` and
  // `org_members`, the route is `/api/auth/orgs`, and the column every
  // visibility rule reads is `org_id`. A variable holding one of those rows
  // cannot be named after anything else without describing a different thing.
  "topics", "topic", "armonia", "tauri", "kanban", "pane", "panes",
  "org", "orgs",
  // `desktop` is what this product calls its shell (`desktop-tauri/`) and the
  // address that shell proxies to (`DESKTOP_SERVER_HOST` in
  // `client/src/lib/shell/net.ts`): plain English the 1934 list does not
  // carry. The baseline had grandfathered seven names with it (`isDesktop`,
  // `desktopSidebarWidth`, the three `DESKTOP_SERVER_*`) rather than face the
  // question, and the e2e fake-shell guard test has to name the constant it
  // reads (2026-09-28).
  "desktop",
  "jcode", "unfollow",
  "sharing", "inflight", "worktree", "worktrees", "dispatcher", "dispatch", "board", "boards", "drawer",
  // tech and tooling
  "ts", "tsx", "js", "jsx", "api", "apis", "url", "urls", "uri", "uuid", "id", "ids",
  "http", "https", "ws", "wss", "sql", "sqlite", "db", "json", "jsonl", "yaml", "css",
  // `preroll` is the audio captured before a socket is ready (a term from live
  // broadcasting), and `capabilities` is the name of the endpoint the client
  // asks: both are English the 1934 word list does not carry.
  "preroll", "capabilities",
  // `stt` is speech-to-text everywhere in this repo (`/api/stt`, `sttCapabilities`)
  // and `committed` is the name Scribe gives to a settled transcript segment:
  // a regular past participle the 1934 word list simply does not carry.
  "stt", "committed",
  // `realtime` is how ElevenLabs names the streaming model, the WebSocket route
  // and the token type (`scribe_v2_realtime`, `realtime_scribe`): writing it as
  // two words here would stop the code matching the protocol it speaks. `pcm`
  // is the audio encoding those sockets carry, and `wav` the container the test
  // fixtures are stored in.
  "realtime", "pcm", "wav",
  "html", "dom", "ui", "ux", "cli", "cwd", "env", "pid", "cpu", "ram", "os", "io",
  "utf", "ascii", "regex", "regexp", "async", "await", "iife", "impl", "init",
  "dict", "dicts", "payload", "payloads", "pixel", "pixels", "png", "jpeg", "byte", "bytes", "svg", "webp", "baseline", "baselines", "ratchet", "camelcase", "snake",
  "decl", "decls", "has", "was", "were", "does", "did", "seen", "known", "unknown",
  "config", "configs", "params", "param", "args", "arg", "ctx", "msg", "msgs",
  "req", "res", "err", "src", "dest", "dir", "dirs", "tmp", "temp", "num", "str",
  "bool", "int", "idx", "len", "min", "max", "avg", "prev", "curr", "cur", "el",
  "ref", "refs", "props", "prop", "attr", "attrs", "elem", "btn", "nav", "auth",
  "admin", "repo", "repos", "sha", "diff", "diffs", "commit", "commits", "git",
  "npm", "bun", "vite", "react", "playwright", "sse", "mcp", "pty", "ptys", "ipc",
  // The ISO 4217 code of the currency this repo prices in. Every model price
  // list, every cost probe and every spend cap is denominated in it, so the
  // three letters are the name of the thing, not an abbreviation of a word.
  "usd",
  // The browser pane's own nouns. `web2` is a 1934 dictionary: it does not
  // carry `download`, and the feature it names is a menu on screen.
  "download", "downloads",
  // words the language of software invented
  "dedupe", "dedup", "stringify", "serializable", "nullable", "iterable",
  "truthy", "falsy", "boolean", "enum", "enums", "middleware", "callback",
  "callbacks", "timestamp", "timestamps", "throttle", "debounce", "memoize",
  "hydrate", "rehydrate", "unmount", "remount", "prefetch", "refetch", "rerender",
  "resnapshot", "unsubscribe",
  "teardown", "backoff", "changeset", "workspace", "workspaces", "toolbar",
  "tooltip", "dropdown", "popover", "checkbox", "placeholder", "viewport",
  "scrollbar", "sidebar", "keyframe", "keyframes", "flex", "grid", "svg", "png",
  "jpg", "webm", "gif", "pdf", "blob", "cors", "csrf", "xhr", "oauth", "jwt",
  // The rest of the OAuth vocabulary, arrived with the sign-in for remote MCP
  // servers (`server/providers/native/mcp-oauth.ts`). `metadata` is plain
  // English in 2026 that the 1934 list does not carry, and it is also the
  // specifications' own noun: RFC 8414 is titled "Authorization Server
  // Metadata" and the challenge parameter is literally `resource_metadata`.
  // `pkce` is the acronym RFC 7636 gave itself, and `www` is not an
  // abbreviation anybody chose here: it is the first half of the
  // `www-authenticate` header name in RFC 9110. Renaming around any of the
  // three would make the code stop naming the thing it implements.
  "metadata", "pkce", "www",
  "utc", "iso", "ms", "sec", "px", "rem",
  // Plain English that web2 (`/usr/share/dict/words`, the list this gate reads)
  // simply does not carry. It has "boxberry" and "boxcar" but not "box", so
  // `IDENTITY_GLYPH_BOX` and `ROW_ACTION_BOX` read as foreign. The word is not
  // the problem; the dictionary is.
  "box", "boxes",
  // More plain English web2 lacks, met in the organizations preview
  // (`client/src/ui`, `client/src/ui-gallery`): inflections and everyday nouns
  // ("using", "modified", "categories", "startup", "demo") that any newer list
  // carries; web2 is from 1934.
  "activities", "anonymization", "anonymize", "callout", "categories", "copies", "customize", "demo", "densities",
  "editable", "embedded", "evaluator", "evaluators", "families", "mapping", "modified", "newer", "numeric",
  "oddities", "planned", "rerecord", "slowest", "startup", "summaries", "updating", "using", "weakest",
  // Proper nouns of the organizations preview's example data: the two example
  // organizations (Consorzio di Pontesempio, VERDEA), the programs and services their
  // flows talk to (ProtocolloPro, PEC = certified e-mail, Normattiva, BURC = the
  // regional bulletin, WhatsApp). The code names the thing it simulates.
  "burc", "halley", "pontesempio", "normattiva", "pec", "orbit", "whatsapp",
  // Platforms and devices the code has to name to test them. Proper nouns: no
  // dictionary carries "iPhone", and the user-agent constants in
  // `push/environment.test.ts` cannot say which device they impersonate
  // without them.
  "ios", "ipad", "ipados", "iphone", "macos", "android",
  // Interface vocabulary and the shorthand this codebase reads in field names,
  // neither of which web2 carries. "avatar" is what the GitHub payload calls
  // the face (`avatarUrl`) and what the profile surface draws in four places;
  // "stats" is the name of the server field the profile renders
  // (`persona.stats`), so the component that draws it would otherwise have to
  // be named after something the payload does not say.
  "avatar", "avatars", "stats",
  // The board's own column names, and two more words web2 does not have.
  // "todo" is a STATUS this product stores and routes on (`status: "todo"`),
  // so a variable holding the card in that column cannot be called anything
  // else without lying about which column it came from. "inline" is the CSS
  // display value the topbar helper measures; "kpi" is what the dashboard
  // calls its own numbers, route included (`/api/dashboard/kpis`).
  "todo", "inline", "kpi", "kpis",
  // Names the Discord IPC layer cannot avoid. "darwin" is what
  // `process.platform` calls macOS and what `getconf DARWIN_USER_TEMP_DIR`
  // spells, so the helper that reads that directory has no other honest name;
  // "ack" is the acknowledgement frame the protocol sends back
  // (`onActivityAck`), a term of art older than this codebase; "app" is what
  // Discord itself calls the application whose name it returns (`appName`, from
  // `applicationName`), and web2 carries neither.
  "darwin", "ack", "acks", "app", "apps",
  // The vocabulary of shards and system probes. Not this project's jargon:
  // these are the names the tools give themselves. `lsof` and `pgid` are
  // printed by the operating system (`pgids` is just their plural), `xml` and
  // `junit` are the format and the schema of the report Playwright writes, and
  // `selftest` is what this repo has called the proof that a gate can go red
  // for as long as it has had gates. `newest` and `overlapping` are plain
  // English: web2 carries `new` and `overlap` but not those forms, and
  // renaming them would make the name worse, not more English.
  "lsof", "pgid", "pgids", "xml", "junit", "selftest", "newest", "overlapping",
  // `unix` is a proper noun, and the code has to name it to tell the two PATH
  // separators apart (`:` there, `;` on Windows) — web2 carries neither it nor
  // `darwin`, `macos` and `ios`, which are already up there for the same
  // reason. `sep` is this repo's abbreviation for a separator and reads like
  // `cfg`, `msg` and `ctx` above it: spelling it out would not make the name
  // more English, only longer.
  "unix", "sep",
  // `spawnable` is coined English of the kind this list already carries
  // (`dedupe`, `stringify`, `nullable`): "can be spawned", said of an agent the
  // machine could actually start. No dictionary has it and no rename improves
  // it — `startable` would be the same word with a worse root.
  "spawnable",
  // `held` is plain English — the past participle of "hold" — and web2 carries
  // `hold` but not it, exactly like `seen`, `known` and `was` a few lines up.
  // `rgb` and `hsl` are the colour spaces CSS itself names, siblings of `css`
  // and `svg` already on this list.
  "held", "rgb", "hsl",
  // The two words of shortcuts. `shortcut` is plain English that web2 does not
  // carry (it has `short` and `cut` separately), and `ctrl` is the name the
  // keyboard gives itself — it belongs next to `cmd` and `alt` for that reason.
  "shortcut", "shortcuts", "ctrl",
  // THE FIRST HARVEST OF THE GATE THAT ACTUALLY RAN (27/08/2026). CI had never
  // judged a name: no word list on `ubuntu-latest`, so the 184 names below were
  // only ever visible on a Mac. Most of them are not Italian at all, they are
  // English or shop talk that a 1934 word list cannot carry, so they belong
  // here. The Italian ones were renamed in the same commit, which is the only
  // honest split between these two piles.
  //
  // Shorthands this code reads everywhere, siblings of `cfg`, `ctx` and `msg`
  // already above: `deps` is the injected-dependencies bag of a dozen modules,
  // `cls` a CSS class name, `pos` a position, `pct` a percentage, `abs` is
  // `path.resolve`/`Math.abs`, `seq` a sequence number, `proc` a child process,
  // `cmd` a command line, `pkg` a package.json, `argv` the process arguments as
  // Node spells them, `ext` a file extension, `orig` the original value, `def` a
  // definition record, `conf` a config file, `lib` the Rust crate root
  // (`lib.rs`), `mic` the microphone, `info` the payload of an event.
  "deps", "cls", "pos", "pct", "abs", "seq", "proc", "cmd", "pkg", "argv",
  "ext", "orig", "def", "defs", "conf", "lib", "mic", "info", "cfg",
  // Words of the trade, printed by the tools themselves. `checkpoint` is this
  // product's own noun for a saved turn (the API route says so), `timeout` is
  // what every timer API calls it, `outfile` is the flag name of the test
  // reporter, `endpoint` is what the browser engines return, `runtime`,
  // `standalone`, `loopback`, `lookback`, `keyword`, `enqueue`, `stdio`, `rpc`,
  // `descriptor`, `rollup` and `classify` are all plain technical English that
  // web2 does not carry. `unsub` is the unsubscribe function every store
  // returns, `subtask` is a board word, `unlayered` is CSS that sits outside an
  // `@layer`, `pinnable` and `dedent` are coinages of the same family as
  // `spawnable` and `dedupe` above.
  "checkpoint", "checkpoints", "ckpt", "timeout", "timeouts", "outfile",
  "endpoint", "endpoints", "runtime", "standalone", "loopback", "lookback",
  "keyword", "keywords", "enqueue", "stdio", "rpc", "descriptor", "rollup",
  "classify", "unsub", "subtask", "subtasks", "unlayered", "pinnable", "dedent",
  "ops", "csv", "favicon",
  // Plain English in a form web2 skips: it has `body`, `drop`, `trim`,
  // `enclose` and `delivery` but not these. Renaming them would make the names
  // worse, not more English, which is the same reason `held`, `seen` and
  // `newest` are already on this list.
  "bodies", "dropped", "trimmed", "enclosing", "deliveries",
  // Proper nouns the code has to name to talk to them: an operating system, a
  // browser engine, a debugging protocol, two model vendors, and the acronym
  // the voice loop uses for voice activity detection.
  "linux", "webkit", "cdp", "groq", "kimi", "vad",
  // `mtime` is the name the filesystem gives that field — `stat` prints it,
  // Node exposes it as `mtimeMs`. Spelling it `modificationTime` in a helper
  // that reads `st.mtimeMs` would make the code harder to follow, not more
  // English.
  "mtime",
  // Two words the terminal and the bundler own. `scrollback` is what a terminal
  // emulator calls the lines that scrolled past (xterm.js exposes it as the
  // `scrollback` option, and this product's own pitch is that it survives a
  // restart), and `preload` is the platform's verb for asking for a resource
  // before it is needed (`<link rel="preload">`, Vite's `__vitePreload`). A
  // helper that reads one and calls the other cannot be named after anything
  // else without describing a different thing.
  "scrollback", "preload",
  // The name of the thing itself: `cron` is a member of `PANE_TYPES` and of
  // `UTILITY_PANEL_TYPES`, it is the pane id (`__cron__`), the label key and
  // the tab the user opens. A loader for that pane's chunk can only be called
  // after it — the older names around it (`CronJobsPanel`, the `cron:` pane
  // type) predate this gate and sit in the baseline, so the word was already
  // the project's and only new spellings of it were being stopped.
  "cron",
  // The names the swap freezer cannot avoid, because they are the platform's
  // own. `lstart` is the `ps` column that says when a process started, and it
  // is the whole identity check against a recycled pid (`rootLstart`,
  // `leaderLstart`); `xpc` is what macOS calls the out-of-process services a
  // WebKit page runs in, which `launchctl print` lists under that word.
  "lstart", "xpc",
  // The same hole, three more from the same layer: `ppid` and `rusage` are the
  // names of the `ps` column and of the macOS call that answer "who is the
  // parent" and "how much is this process holding" (`proc_pid_rusage`), and
  // `launchctl` is the tool whose output tells an app's XPC services apart.
  "ppid", "rusage", "launchctl",
  // `fbm` is fractional Brownian motion, the standard name of the noise the
  // frost's ragged front is built from, and `falloff` is what the same
  // literature calls the decay at the edge of a brush.
  "fbm", "falloff",
  // `google` is the name of the company whose APIs the outbound door calls, and
  // `subresource` is the shape of the CLI it calls them through: `gws <service>
  // <resource> [sub-resource] <method>`. Renaming either would mean naming the
  // tool's own arguments something the tool does not call them.
  "google", "subresource",
  // `gmail` is the name of the product, and it is the literal the CLI expects
  // as its service (`gws gmail ...`): the list of its methods that SEND mail
  // has no other honest name than the service it belongs to.
  "gmail",
  // `imap`: the mail protocol the IMAP mailbox adapter speaks (`scripts/mail-adapters/lib/imap-adapter.ts`); `uid` and `uids`
  // are its message identifiers (RFC 3501 UID), the word every IMAP client and library uses.
  "imap", "uid", "uids",
  // `pubsub`: the product name of Google Pub/Sub, the transport of the Gmail `watch` (a pull subscription);
  // its REST resource is literally `pubsub.googleapis.com`.
  "pubsub",
  // `routable`: the regular adjective from `route`, same case as `scanned`
  // above. AICTRL-01's routing switch asks exactly this question of a
  // provider/model pair, and no other word says it (2026-09-22,
  // `shared/task-coding-models.ts`); `retryable`, of a bridge error (2026-10-08).
  "routable", "retryable",
  // `ihdr`, `idat`, `crc`: PNG's own chunk names and checksum, spelled exactly
  // as the PNG spec (ISO/IEC 15948) does, lowercased. The test fixture that
  // builds a real, `sips`-decodable PNG byte-for-byte has no other honest name
  // for the buffers it writes (2026-09-27, `server/providers/native/
  // agent-loop.test.ts`). `sof0`: JPEG's baseline Start-Of-Frame marker, same
  // reasoning, same fixture pattern (`server/providers/native/tools.test.ts`).
  "ihdr", "idat", "crc", "sof0", "sof",
  // Another dictionary hole: `handover` is plain English (the act of handing
  // work over) and the 1934 list does not carry it. It names what a CLI-born
  // child hands to the engine when it comes back native: its starting task
  // and its last report. A name for that pair has no other honest word
  // (2026-10-06, `server/lib/subagent-migration.ts`).
  "handover",
  "emptied", // a past participle the 1934 list lacks, like `held` (`observeTasksEmptied`, 2026-10-09)
  // ciphertext, decrypt, keygen: crypto vocabulary newer than the 1934 list
  // (`encrypt` is there, `decrypt` is not); `keygen` is the exact binary name
  // (`age-keygen`) the secret store spawns (`scripts/lib/auth/secret-store.ts`).
  "ciphertext", "decrypt", "keygen",
]);

function trackedFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--", ...ROOTS], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\0").filter(Boolean)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .filter((f) => !f.endsWith(".d.ts"));
}

/**
 * The identifiers a file DECLARES.
 *
 * Declarations only, and deliberately: a name is chosen once, and that is the
 * edit worth judging. Counting every mention would make one bad name look like
 * forty and turn the baseline into noise.
 */
export function declaredNames(src: string): { line: number; name: string }[] {
  const out: { line: number; name: string }[] = [];
  const decl = /\b(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // Strings are not code. Without this, a test that passes `"const foo = 1"`
    // to this very function declares `foo`, and the gate reports a name that
    // exists only as an example inside quotes.
    const text = lines[i]!.replace(/(["'\`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
    // A declaration inside a comment is not a declaration. Cheap and good
    // enough: a full scanner buys precision the baseline already absorbs.
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) continue;
    for (const m of text.matchAll(decl)) out.push({ line: i + 1, name: m[1]! });
  }
  return out;
}

/** camelCase, PascalCase, snake_case and SCREAMING_SNAKE into lowercase words. */
export function words(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3);
}

function loadDictionary(): Set<string> | null {
  for (const p of DICTS) {
    if (!existsSync(p)) continue;
    const set = new Set<string>();
    for (const w of readFileSync(p, "utf8").split("\n")) {
      const t = w.trim().toLowerCase();
      if (t) set.add(t);
    }
    if (set.size > 1000) return set;
  }
  return null;
}

/** A word is fine when English knows it, when the project declared it, or when
 *  it is the plural or the third person of something either of them knows. */
export function isKnown(word: string, dict: Set<string>): boolean {
  if (PROJECT_WORDS.has(word) || dict.has(word)) return true;
  for (const suffix of ["s", "es", "ed", "ing", "d", "r"]) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, -suffix.length);
      if (stem.length >= 3 && (dict.has(stem) || PROJECT_WORDS.has(stem))) return true;
    }
  }
  return false;
}

/**
 * The baseline records the NAMES, not how many there are.
 *
 * A count answers "did the debt grow" and nothing else. Two things follow, and
 * both were visible the first time this gate went red: it could not say WHICH
 * name was new, so it listed the file's oldest offenders and sent you to
 * `MAX_FANOUT` when you had just written something else; and renaming one bad
 * name while adding another kept the total identical, which is a green on a
 * change that fixed nothing. Names cost a bigger file and buy an exact answer.
 */
type Baseline = { $schema: string; files: Record<string, string[]> };

/**
 * The baseline as written to disk: files and names sorted, and NO date.
 *
 * It carried a `generated` date until 01/10/2026, on line 3, rewritten by every
 * `--update-baseline`: two branches that recorded names in different files on
 * different days conflicted on that line and nowhere else (the file was in 5 of
 * the 114 conflicting merges of the 30 days before). The date said nothing that
 * git log does not.
 */
export function serializeBaseline(perFile: Map<string, string[]>): string {
  const files: Record<string, string[]> = {};
  for (const f of [...perFile.keys()].sort()) files[f] = perFile.get(f)!;
  const payload: Baseline = { $schema: "identifier-language-baseline-v1", files };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function readBaseline(): Record<string, string[]> {
  if (!existsSync(BASELINE)) return {};
  try { return (JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline).files ?? {}; }
  catch { return {}; }
}

/**
 * The scan runs only when this file IS the command.
 *
 * Without the guard, importing it to test `declaredNames` executed the whole
 * gate — and on the day the gate is red its `process.exit(1)` would kill the
 * test run that proves it works. A check whose own tests cannot run while it is
 * failing is a check you cannot fix.
 */
if (import.meta.main) {
  const dict = loadDictionary();
  if (!dict) {
    // Exiting 0 here read as approval for as long as this gate existed in CI:
    // no word list on `ubuntu-latest`, one printed line, green. A gate that
    // cannot measure has to stop the build, not narrate its own absence.
    console.error(`[identifier-language] no English word list on this machine (looked in: ${DICTS.join(", ")}).`);
    console.error("Cannot judge names, so this gate FAILS instead of passing blind.");
    console.error("  Debian/Ubuntu: sudo apt-get install -y wamerican");
    console.error("  macOS: /usr/share/dict/words ships with the system");
    console.error("  elsewhere: point IDENTIFIER_LANGUAGE_DICT at a one-word-per-line English list");
    process.exit(2);
  }

  const perFile = new Map<string, string[]>();
  const hits: { file: string; line: number; name: string; bad: string[] }[] = [];
  for (const file of trackedFiles()) {
    const names: string[] = [];
    // A file git still TRACKS but that is no longer on disk (a deletion not yet
    // staged, mid-refactor) used to kill the gate with an uncaught ENOENT:
    // measured on 2026-09-02 while removing `no-personal-data-debito.ts`. A gate
    // that dies is a gate that stops measuring the other 3800 files, and the
    // stack trace it printed said nothing about the deletion that caused it.
    let source: string;
    try {
      // A link is a pointer to a tracked file that is read at its own path.
      if (lstatSync(join(ROOT, file)).isSymbolicLink()) continue;
      source = readFileSync(join(ROOT, file), "utf8");
    } catch {
      continue;
    }
    for (const d of declaredNames(source)) {
      const bad = words(d.name).filter((w) => !isKnown(w, dict));
      if (bad.length === 0) continue;
      names.push(d.name);
      hits.push({ file, line: d.line, name: d.name, bad });
    }
    if (names.length > 0) perFile.set(file, [...new Set(names)].sort());
  }

  if (process.argv.includes("--update-baseline")) {
    writeFileSync(BASELINE, serializeBaseline(perFile));
    console.log(`[identifier-language] baseline scritta: ${perFile.size} file, ${[...perFile.values()].reduce((a, b) => a + b.length, 0)} nomi.`);
    process.exit(0);
  }

  const baseline = readBaseline();
  const offenders: { file: string; names: string[] }[] = [];
  for (const [file, names] of perFile) {
    const known = new Set(baseline[file] ?? []);
    const newNames = names.filter((n) => !known.has(n));
    if (newNames.length > 0) offenders.push({ file, names: newNames });
  }
  const gone: string[] = [];
  for (const [file, names] of Object.entries(baseline)) {
    const current = new Set(perFile.get(file) ?? []);
    const removed = names.filter((n) => !current.has(n));
    if (removed.length > 0) gone.push(`    ${file}: ${removed.length} in meno (${removed.slice(0, 4).join(", ")}${removed.length > 4 ? ", …" : ""})`);
  }

  if (offenders.length > 0) {
    console.error("[identifier-language] nomi nuovi che l'inglese non conosce:\n");
    for (const { file, names } of offenders) {
      for (const nome of names) {
        const h = hits.find((x) => x.file === file && x.name === nome);
        console.error(`  ${file}:${h?.line ?? "?"}  ${nome}  (${h?.bad.join(", ") ?? ""})`);
      }
    }
    console.error("\nLo standard e' l'inglese, names compresi. Rinomina, oppure aggiungi la");
    console.error("parola a PROJECT_WORDS in scripts/check-identifier-language.ts se e' un");
    console.error("termine di questo progetto. Non riscrivere la baseline per farlo tacere.");
    process.exit(1);
  }

  if (gone.length > 0) {
    console.log("[identifier-language] debito sceso, rilancia con --update-baseline per fissarlo:");
    for (const r of gone) console.log(r);
    process.exit(1);
  }

  console.log(`[identifier-language] OK - ${[...perFile.values()].reduce((a, b) => a + b.length, 0)} nomi non inglesi, tutti gia' nella baseline.`);

}
