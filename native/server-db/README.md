# server-db

`server/db.ts`, `server/db/**` and the migrations they run, as a Rust library
(change `server-on-rust`). Not wired to any server yet: Bun still runs its own
code.

- No global state: the database is a parameter or a `Database` the caller owns;
  the clock, the ids and the log come in through the `Env` trait.
- The migrations are the `.sql` files of `server/db/migrations`, baked in by
  `build.rs`. A step written in code in `server/db/migration-steps.ts` needs its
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
