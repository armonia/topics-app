# Declared changes to the merge queue (GATE-37)

A pull request that changes what the merge queue or a push to main runs says so
here, or `scripts/ci-pr-jobs.test.ts` stays red. The declaration sits in the
diff, so the review sees that the gate changes on purpose.

**One new file per pull request**, never a line added to someone else's file:
`.github/ci-queue-changes/<card-or-branch>-<what>.txt`. Two pull requests that
each add their own file cannot conflict, on GitHub either.

Inside, one line per difference, copied from the red test
("merge_group and push are the same as on main"):

```
merge_group: unit-shard step Install age changed
push: unit-shard step Install age changed
```

Blank lines and `#` comments declare nothing. Only the lines a pull request adds
since its merge base with `origin/main` count, so a file already on main covers
nothing: delete old ones at will.
