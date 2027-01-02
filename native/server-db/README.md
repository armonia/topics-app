# server-db

`scripts/lib/db/db.ts`, `server/db/**` and the migrations they run, as a Rust library
(change `server-on-rust`). Not wired to any server yet: Bun still runs its own
code.

- No global state: the database is a parameter or a `Database` the caller owns;
  the clock, the ids and the log come in through the `Env` trait.
- The migrations are the `.sql` files of `runtime/db/migrations`, baked in by
  `build.rs`. A step written in code in `scripts/lib/db/migration-steps.ts` needs its
  twin in `src/steps.rs`: the parity test fails on the difference.
- `rusqlite` stays on the version of `native/gate`: one `libsqlite3-sys` per
  binary.

```sh
cargo test --release --manifest-path native/server-db/Cargo.toml
cargo build --release --manifest-path native/server-db/Cargo.toml
bun test ./native/server-db/parity.test.ts
```

Not here: `db-slow-log` (a wrapper around Bun's statements) and
`test-schema.ts` / `migration-indexes-test-support.ts` (helpers of Bun's tests).

Open differences from Bun, reproduced by the ignored tests
(`cargo test ... -- --ignored`), two from the bundled SQLite being older and
built with fewer options than Bun's (3.50.2 against 3.54.1 with Bun 1.4.5):

- a REAL turned into text keeps 15 digits where Bun writes up to 17;
- `floor`, `pow`, `log`, `median`, `percentile_cont` and the like are missing.

And one kept on purpose: a tool call nested some 40,000 levels deep fails the
migration in Bun (stack overflow) and not here.
