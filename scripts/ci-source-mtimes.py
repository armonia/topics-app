#!/usr/bin/env python3
"""Gives unchanged sources the mtime the cached build saw them with. CI only.

Cargo judges a path crate by the mtimes of its sources, and a fresh checkout stamps
every file with "now": a restored `target/` rebuilt all of our own crates, although
their artifacts were there. A file whose git blob is the one the manifest recorded
gets the recorded mtime back; every other file keeps the checkout's, which is newer
than any cached artifact. Directories follow their git tree, because a build script
may watch one (`server-db` watches the migrations).

Never the commit time: an old commit merged today would look older than the cached
artifact and cargo would ship the stale one.

Usage: ci-source-mtimes.py <manifest>   (from the root of the checkout)
Run it after restoring the cache and before building; the manifest is rewritten and
has to be cached together with `target/`.
"""
import json
import os
import subprocess
import sys


def tracked(root="."):
    """Path -> git object id, for every tracked file and directory."""
    def git(*args):
        out = subprocess.run(["git", "-C", root, *args], check=True, capture_output=True).stdout
        return [entry for entry in out.split(b"\0") if entry]

    # What differs from HEAD is not the content HEAD's ids name: left out, so it stays new,
    # and so does every directory above it.
    dirty = set()
    for path in git("diff", "--no-renames", "--name-only", "-z", "HEAD") + git("ls-files", "--others", "--exclude-standard", "-z"):
        name = os.fsdecode(path)
        while name:
            dirty.add(name)
            name = os.path.dirname(name)

    ids = {}
    # `100644 blob <id>\t<path>`; `-t` lists the directories too.
    for entry in git("ls-tree", "-r", "-t", "-z", "--full-tree", "HEAD"):
        meta, path = entry.split(b"\t", 1)
        mode, kind, oid = meta.decode().split()
        # A symlink's target and a submodule are not ours to stamp.
        name = os.fsdecode(path)
        if mode == "120000" or kind == "commit" or name in dirty:
            continue
        ids[name] = oid
    return ids


def main(manifest):
    try:
        with open(manifest, encoding="utf-8") as handle:
            previous = json.load(handle)
    except (OSError, ValueError):
        previous = {}

    current, restored = {}, 0
    for path, oid in tracked().items():
        known = previous.get(path)
        if known and known[0] == oid:
            os.utime(path, ns=(known[1], known[1]))
            restored += 1
        current[path] = [oid, os.stat(path).st_mtime_ns]

    os.makedirs(os.path.dirname(manifest) or ".", exist_ok=True)
    with open(manifest, "w", encoding="utf-8") as handle:
        json.dump(current, handle)
    print(f"source mtimes: {restored} unchanged of {len(current)} tracked paths")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
