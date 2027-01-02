# Hub

The usage and routing service that runs next to Topics: one process, one
supervisor and a replaceable worker. It is a separate service, installed and
updated by Topics. The release flow of the app never builds it
(`tests/unit/release-flow-skips-modules.test.ts`).

> **Do not install this copy over a hub that is already running without comparing the two first.** The sources here can
> lag behind the ones a live hub was built from. On 21/12 a build of this folder was copied over a running service and
> took away its newest fixes for 41 hours, among them the one that stops the proxy from retrying accounts already at 429.

What it does:

- **Account proxy** (`rust/hub-service/src/sb/`): a proxy in front of the model
  vendor that picks the account with quota left, keeps a weekly reserve, reads
  usage from the answers and files it per session folder.
- **Reads** (`rust/hub-service/src/reads/`): the cards of the hub (machines,
  services, census of processes, forecast, alerts, board).
- **Core** (`rust/hub-core`): pacing, delegation, the waiting queue, the
  device time zone, the configuration. No async server inside.
- **Supervisor** (`rust/hub-service/src/supervise.rs`, `handover.rs`): reload
  without losing a running answer (`scripts/hub-reload.sh`).

## Layout

```
Cargo.toml            workspace of the two crates
rust/hub-core         the logic, with the JSON cases it must reproduce
rust/hub-service      the service, its tests and four small binaries
scripts/hub-reload.sh SIGHUP to the supervisor, exits 0 / 1 / 4
```

## Run the tests

```
cargo test --manifest-path services/hub/Cargo.toml
```

CI: `.github/workflows/hub.yml`, only when `services/hub/**` changes.

## Configuration

Nothing about one machine is in the code. Paths come from the optional
configuration file and from environment variables, all empty by default:

| Variable | Meaning | Default |
|---|---|---|
| `USAGE_HUB_STATE` | state folder of the service | `~/.local/share/usage-hub/hub-service` |
| `USAGE_HUB_GOLDEN` | recorded answers for `golden-diff` | `<data>/golden` |
| `USAGE_HUB_OVERRIDES` | pacing overrides file | `~/.local/state/usage-hub/overrides.json` |
| `HUB_HETZNER_TOOL` | command that reads the remote server card | `cloud-server-state` in the owner's tools folder |
| `HUB_SERVICE_LABEL` | service-manager label for `hub-reload.sh` | empty |

`hub-service --print-paths` shows the paths in effect.

### The Node side (`--hub-dir`)

A few reads and the shed tick still run short-lived Node scripts
(`bin/hub-read.mjs`, `bin/hub-tick.mjs`). Those scripts and their `src/`
tree are not part of this repository. `--hub-dir DIR` (or `USAGE_HUB_DIR`)
names the folder that holds them, together with `config.json` and
`services.json`. The default is empty: the working directory. With no Node
folder there, the native reads and the proxy work as usual and only the
reads that go through the bridge fail with a clear error. To keep the
configuration files in the data folder, point `--hub-dir` at a folder that
links to them, or set `USAGE_HUB_CONFIG` to the file.

## Left out of the import

The original project is a Node dashboard with the Rust service replacing its
proxy. Only the Rust part is imported, because it is the generic core and the
part with its own tests.

- **Node dashboard and modules** (`src/`, `modules/`, `public/`, `bin/`): they
  are bound to one installation (its sessions, its agents, its old home
  folders) and carry real paths, accounts and addresses in code and tests.
- **Golden recordings and fixtures of the Node tests** (`test/`): real answers
  of an instance; they never ship with the code.
- **Swap, rollback and install scripts** (`rust/bin/`, most of `scripts/`):
  they replace the live service of one machine and name its labels.
- **`r4-bench`**: the bench against the Node original, which is not imported.
- **Generators of the JSON cases** (`rust/hub-core/tests/*.mjs`): they import
  the Node sources; the generated JSON stays and `cargo test` replays it.
- **Studies and screenshots** (`docs/`, `DESIGN.md`).

Each can come back one at a time, with its instance data replaced by invented
names, as its own change.

## Known names

The process census recognises the services of the channels module by their
service-manager labels (`com.jarvis.*`). The channels module keeps those labels, so they stay.
