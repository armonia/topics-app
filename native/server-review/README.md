# topics-server-review

Delivery checks, CI evidence, previews and visual proof of the Topics server,
translated from the 48 files of the `review` entry in
`openspec/changes/server-on-rust/ownership.json`. A library only: no route, no
wiring, nothing changes for who uses the app.

## Build and prove

```sh
cargo test                                  # in this folder
cargo clippy --all-targets
cargo build --bins                          # the four drivers of the parity tests
bun test native/server-review/parity/       # from the repository root, after bun install
```

The parity tests hold the Rust code to what the Bun code answered to the same
inputs (answers, errors and port calls), recorded in `*.cases.json`.
`ci-phase.test.ts` replays whole conversations of the driver, taped while every
answer was equal to Bun's. GitHub, the browser, the preview server and the model are fakes.

## File by file

| group | TypeScript | Rust |
| --- | --- | --- |
| ci | `services/ci-evidence` | `ci/{evidence,wait,draft,port,github,rows}.rs` |
| ci | `services/ci-evidence-fault`, `ci-fail-log`, `ci-supersede`, `ci-zero-job-rerun` | `ci/{fault,fail_log,supersede,zero_job}.rs` |
| ci | `services/github-etag`, `github-gate` | `ci/{etag,gate,spawn}.rs` |
| ci | `services/commit-ci-green`, `pr-checks-reread` | `ci/rollup.rs` |
| ci | `services/ci-card-evidence` | `ci/pictures.rs` |
| ci | `services/main-ci-watch`, `shared/ci-quarantine` | `ci/{main_ci,quarantine}.rs` |
| ci | `pr-waits/checks`, `pr-waits/service` | `ci/{pr_checks,pr_waits}.rs` |
| ci | `routes/tasks-ci-phase`, `tasks-ci-resume`, `tasks-ci-rerun` | `ci/{phase,after,rerun_ask}.rs` |
| checks | `services/checks-gate`, `checks-lights`, `stale-checks-note` | `checks/{gate,lights,stale_note}.rs` |
| checks | `services/review-checks`, `tasks-checks` | `checks/{runner,parse,format,text}.rs` |
| checks | `services/review-checks-brakes` | `checks/{brakes,cancel}.rs` |
| checks | `services/tasks/review-bounce`, `lib/stale-stream-verdict` | `checks/{review_bounce,stale_stream}.rs` |
| checks | `routes/regenerate-evidence`, `tasks-review-sweep` | `checks/{regenerate,sweep}.rs` |
| preview | `services/preview-manager` | `preview/{manager,boot,review,gates,abort,net}.rs` |
| preview | `services/preview-browser`, `preview-engine-install` | `preview/{browser,engine_install}.rs` |
| preview | `services/preview-chat`, `preview-command`, `chat-preview-diff`, `boot/chat-preview` | `preview/{chat,command,chat_diff,chat_wiring}.rs` |
| preview | `shared/preview-kind`, `shared/preview-view` | `preview/{kind,view}.rs` |
| evidence | `services/visual-ok-gate`, `visual-proof`, `visual-zone-check` | `evidence/{visual_ok,visual_proof,zone_check}.rs` |
| evidence | `services/preview-own-evidence`, `tasks/shared-previews`, `routes/topics-preview` | `evidence/{own_evidence,shared_previews,topic_previews}.rs` |
| evidence | `services/review-ask-classifier`, `review-discord-thread`, `task-local-files-verdict`, `dispatch-admission-preview` | `evidence/{ask_classifier,review_thread,local_files,admission_preview}.rs` |

Not translated:

- `shared/preview-retirement.ts`: only the client imports it
  (`TaskDetail.tsx`), so it stays TypeScript.
- `services/ci-evidence.testkit.ts`: fakes of the Bun tests, no production caller.

## Bun defects, reproduced

Parity comes first; fix them in both.

- Two preview boots of the same source at the same instant start two servers,
  and only the last one is remembered (`preview/boot.rs`).
- The used ports are read before the probes, so two boots at the same instant
  can pick the same port and the second server dies on it (`preview/boot.rs`).
- `http://[::1]/` is not seen as a local URL: the host name keeps its brackets
  (`preview/gates.rs`).
- The zone check adds 128 + 128 in one byte, so a white pixel becomes black
  (`evidence/zone_check.rs`).
- Measuring before the land without the repository door calls a missing function
  and the measure fails (`ci/phase.rs`). The phase is off without that door, so
  only a direct call of the hook reaches it.
- A comment refused while the queue gives a measure up (`abandon`) fails the
  round after the mark is already closed (`ci/after.rs`).

## Ports to wire (`src/ports/`)

None is wired: the tests use fakes.

- `checks`: `CheckWords`, `RunRegistry`, `Processes`, `SlotLines`,
  `RemoteChecks`, `SwapWords`, `ServerLog` (together `ChecksHost`),
  `ChecksLights`, `BounceDesk`, `ReviewDesk`.
- `ci`: `Contract`, `Priority`, `Git`, `Pictures`, `Board`, `Rounds`, `Claims`,
  `LandingPath`, `QueueHooks`, `IntegrationQueue`, `Integration`, `Lands`,
  `Models`, `RerunStore`, `Chats`. `QueueHooks` goes the other way: this crate
  implements it for the host's queue.
- `evidence`: `CommentAuthors`, `MediaPaths`, `AskClasses`, `ModelRunner`,
  `PngCodec`, `TaskCards`, `ChatTexts`, `ChannelBridge`, `ProofTools`,
  `DeliveryFiles`, `AdmissionReadings`.
- `preview`: `PreviewProcess`, `PreviewHost`, `ProjectTools`, `GitOut`,
  `TopicCommands`, `CaptureEngine`, `CaptureBrowser`, `CapturePage`.

`tasks` and `task_comments` keep one writer, outside this crate: every write of
it goes through `Board` and `TaskCards`.
