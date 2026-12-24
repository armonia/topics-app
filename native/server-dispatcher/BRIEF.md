# Common brief (temporary, never committed: delete before delivery)

Job: translate the Bun task dispatcher (`server/services/task-dispatcher*.ts`, `server/boot/dispatch*.ts`) to Rust in `native/server-dispatcher`.
Base: `native/server-core` (Ctx, Db, Bun::call, Events, Reply, js helpers). Use it. Translation model already measured: `native/server-files` (parity.test.ts + driver.ts + src/bin).

## Rules
- PARITY first: same inputs, same outputs, errors included, proven by running Bun's code and Rust's code (bun test + a Rust driver binary under src/bin). Port the cases the Bun tests say matter. A Bun bug is reproduced, and listed in your report.
- Code nobody calls: do not translate, list it.
- You do NOT translate files of other owners (`openspec/changes/server-on-rust/ownership.json`). What you need from them is a method of a trait in `src/ports*.rs`, with only the functions you use; tests use a fake implementation.
- The dispatcher writes NO table itself: every write (also task_fallback_moves, which has a second writer in Bun) goes through a port.
- No `unwrap`/`expect`/panicking index on data from outside. No personal name, path, credential, server. Identifiers and comments in English, no long dash anywhere. Italian strings the Bun code shows to people are copied byte for byte (mark the line `// allow-italian: <reason>`).
- Strings: mind JS semantics (slice/length are UTF-16 units, `\s` set, Math.round, number formatting: see server-core `js`).
- Do not touch: map.md, map.json, ownership.json, tasks.md, workflows, golden, Bun's code. Do not commit, do not push: the parent session does.

## Concurrency model (decided, do not change)
The engine runs on ONE dedicated thread (tokio current_thread + LocalSet): `Rc<Engine>`, state in `RefCell`/`Cell`, `spawn_local` for background turns. So JS semantics hold exactly: a section without await is atomic, interleaving happens only at awaits. NEVER hold a RefCell borrow across an await. The public handle (implements `api::Dispatch`, Send+Sync) posts jobs to that thread. Ports are `Send + Sync`; a port method is async (boxed Send future) only where the TS awaits, sync otherwise. Cards travel as `serde_json::Value` (`api::Task`).

## Building (NEVER cargo on the Mac: a guard blocks it)
From the worktree root (always `cd` there first), on the Windows PC (cargo and bun installed there, ~1 min):
  offload --pc=force --get native/server-dispatcher/Cargo.lock -- 'cd native\server-dispatcher && cargo test 2>&1' 2>&1 | grep -v -e '\*\*' -e Downloaded -e '  Compiling' | tail -60
The command runs in cmd.exe there. A command containing cargo written in a bash heredoc is blocked too: write files with the write_file tool.
Other agents write other files of the same crate at the same time: if the build fails only in a file that is not yours, wait a couple of minutes or build your part in isolation; never edit their files.

## Report
Short: files translated/left/dead with reason, TS lines and Rust lines, port traits declared, Bun bugs found, exact test commands with exit code.
