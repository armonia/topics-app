#!/bin/sh
# Self-test: a clone shares the blocks, but every file keeps its own mode, mtime and content.
# A read-only source (a sealed release folder) used to make tracked files of other worktrees read-only.
# Usage: dedup-worktree-clones-test.sh [script]
exec python3 - "${1:-$(dirname "$0")/dedup-worktree-clones}" <<'PY'
import os, subprocess, sys, tempfile

script = os.path.abspath(sys.argv[1])
env = dict(os.environ, GIT_CONFIG_COUNT='1', GIT_CONFIG_KEY_0='core.hooksPath', GIT_CONFIG_VALUE_0='/dev/null')
failed = False


def git(d, *a):
    return subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', '-C', d, *a],
                          check=True, capture_output=True, text=True, env=env).stdout


def check(name, got, want):
    global failed
    failed = failed or got != want
    print(f'ok   {name}' if got == want else f'FAIL {name} (want {want}, got {got})')


def scenario(top, name, src_mode, dst_mode):
    main, wt = f'{top}/{name}', f'{top}/{name}-wt'
    os.mkdir(main)
    git(main, 'init', '-q', '-b', 'main')
    git(main, 'config', 'core.fileMode', 'false')
    body = os.urandom(100_000)
    with open(f'{main}/big.bin', 'wb') as f:
        f.write(body)
    git(main, 'add', '.')
    git(main, 'commit', '-qm', 'base')
    git(main, 'worktree', 'add', '-q', '-b', 'side', wt)
    src, dst = f'{main}/big.bin', f'{wt}/big.bin'
    os.chmod(src, src_mode)
    os.utime(src, (1_600_000_000, 1_600_000_000))
    os.chmod(dst, dst_mode)
    os.utime(dst, (1_700_000_000, 1_700_000_000))
    before = os.stat(dst)
    r = subprocess.run([sys.executable, script, main], env=env, capture_output=True, text=True)
    after = os.stat(dst)
    check(f'{name}: exit', r.returncode, 0)
    check(f'{name}: really cloned (new inode)', after.st_ino != before.st_ino, True)
    check(f'{name}: own mode', oct(after.st_mode & 0o7777), oct(dst_mode))
    check(f'{name}: own mtime', after.st_mtime_ns, before.st_mtime_ns)
    check(f'{name}: content', open(dst, 'rb').read() == body, True)
    check(f'{name}: clean for git', git(wt, 'status', '--porcelain'), '')


with tempfile.TemporaryDirectory(prefix='dedup-wt-test.') as top:
    top = os.path.realpath(top)
    scenario(top, 'readonly-source', 0o444, 0o644)
    scenario(top, 'executable-kept', 0o644, 0o755)
    scenario(top, 'readonly-kept', 0o644, 0o444)
sys.exit(failed)
PY
