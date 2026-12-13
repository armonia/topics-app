# Litestream replica: the restore that comes out malformed

Topics can run with a Litestream 0.3.14 replica of `data/topics.db` (see the
`TOPICS_REPLICA_*` variables in the README). This page records why a restore of
that replica can come out corrupted while the live database is fine, and the
patch that closes it.

## Symptom

`litestream restore` of a recent generation, then `PRAGMA integrity_check`:

- `-index 0` up to some index N: `ok`;
- from index N+1 on: `wrong # of entries in index ...`, `Bad ptr map entry`,
  `btreeInitPage() returns error code 11`, `database disk image is malformed`.

Every WAL segment in the replica is valid on its own (salts and checksum chain
match), the live database passes `integrity_check`, and the log shows no
`new generation` with a reason. Two restores of the same index give the same
error: the replica is missing frames, it did not store bad ones.

## Cause

`DB.checkpoint()` in Litestream 0.3.14 does, in this order:

1. copy the WAL tail into the shadow WAL;
2. release its read lock and run `PRAGMA wal_checkpoint`;
3. write one row so the next WAL starts from the beginning (restart).

Nothing stops the application from committing between 1 and 2. Those frames
are backfilled into the database by step 2, the WAL restarts at step 3, and
the frames are overwritten before any copy reads them. Nothing in the log says
so, because `verify()` only compares the shadow WAL with the new WAL, which
starts clean. The replica's next index then changes pages on top of a stale
version: the restore is malformed from that index onwards.

It is not the application's checkpoint and not `incremental_vacuum`: the
reproduction below corrupts with `wal_autocheckpoint = 0` and on a window with
no vacuum round. A busy writer and a niced, slow Litestream make the window
wider; three quiet reproductions came out clean for that reason.

## Patch

`scripts/litestream/v0.3.14-checkpoint-write-lock.patch` holds the write lock
(`INSERT INTO _litestream_lock` in an open transaction) across the copy and the
checkpoint, so no frame can be committed and backfilled without being copied.
The checkpoint runs PASSIVE on another pooled connection; RESTART and TRUNCATE
would wait on the writer lock held by the same process. The trade-off: the WAL
file restarts from the start but is never truncated by Litestream, so after a
large burst it keeps its size on disk until SQLite reuses it.

Build it from the module source:

```sh
go mod download github.com/benbjohnson/litestream@v0.3.14
src="$(go env GOMODCACHE)/github.com/benbjohnson/litestream@v0.3.14"
work="$(mktemp -d)"; cp -R "$src/." "$work"; chmod -R u+w "$work"
(cd "$work" && patch -p1 < <repo>/scripts/litestream/v0.3.14-checkpoint-write-lock.patch \
  && go build -o litestream ./cmd/litestream)
```

Then replace the binary the service runs (keep the old one next to it to go
back), restart the service, and start a fresh generation: a generation that
already lost frames stays broken from that index, the patch only protects what
is copied after it.

## Proof

Throwaway database, a writer doing about 120 small commits per second with
deletes and `incremental_vacuum` (`auto_vacuum = INCREMENTAL`), Litestream under
`nice -n 10`, file replica, 4 to 5 minutes, then restore and `integrity_check`:

| Litestream | `wal_autocheckpoint` | Restore |
|---|---|---|
| 0.3.14 upstream | 1000 | malformed (`Rowid out of order`) |
| 0.3.14 upstream | 0 | malformed (`btreeInitPage() returns error code 11`) |
| 0.3.14 + patch | 1000 | `ok`, same rows and bytes as the live copy (two runs) |

`bun scripts/replica-doctor.ts --restore` runs the same restore and check on a
real replica.

## Restoring from a replica inside iCloud Drive

A file replica kept in an iCloud Drive folder is not always on disk: macOS
evicts old segments and snapshots and leaves placeholders (`dataless` files,
`ls -lO` shows the flag). Litestream cannot read them and the restore fails.
Reading the file to force the download does not work from a background process
either: macOS refuses to materialize it there and the read fails with `EDEADLK`
("Resource deadlock avoided").

What works, before `litestream restore`:

```sh
find "$REPLICA" -type f -flags +dataless -print0 | xargs -0 -n 50 brctl download
# then wait until this prints 0, with a timeout
find "$REPLICA" -type f -flags +dataless | wc -l
```

`brctl download` asks the iCloud daemon for the file, which is allowed from any
process. A wrapper that starts the restore should run this step and give up
with an error after a timeout (no network, account signed out) instead of
handing Litestream a half-local replica. Measured on a real replica with three
evicted WAL segments: the direct read failed with `EDEADLK`, `brctl download`
fetched all three in seconds and the restore came out with
`PRAGMA integrity_check` = `ok`.
