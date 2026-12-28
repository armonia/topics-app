import subprocess, sys, re, collections; sys.path.insert(0, '.')
from rustlex import *
R = 'rn'
git = lambda *a: subprocess.check_output(['git', '-C', R, *a], text=True)
files = [f for f in git('ls-files', '*.rs').split('\n') if f]
touch = collections.Counter(l for l in git('log', '--since=2026-12-07T00:00:00+01:00', '--no-merges', '--format=', '--name-only', 'HEAD').split('\n') if l.endswith('.rs'))
size = {f: open(f'{R}/{f}').read().count('\n') for f in files}
print('rs files', len(files), 'lines', sum(size.values()))
print('== top 20 commits(21d) x lines')
for f in sorted(files, key=lambda f: (-touch[f] * size[f], f))[:20]:
    print(f'{touch[f]*size[f]:8} = {touch[f]:3} x {size[f]:5}  {f}')
over = [f for f in files if size[f] > 800]
prod = set(prod_files(R, ['.']))
print('== files over 800 lines:', len(over), 'of which non-test', sum(f in prod for f in over))
print('== server only (native + server-rs), top 8')
for f in sorted((f for f in files if f in prod and f.startswith(('native/', 'server-rs/'))), key=lambda f: (-touch[f] * size[f], f))[:8]:
    print(touch[f] * size[f], touch[f], size[f], f)
long = []
for f in sorted(prod):
    s = strip_tests(open(f'{R}/{f}').read()); m = mask(s)
    for a in re.finditer(r'\bfn\s+(\w+)', m):
        i = a.end(); d = 0
        while i < len(m) and not (d == 0 and m[i] in '{;'):
            d += {'(': 1, '[': 1, ')': -1, ']': -1}.get(m[i], 0); i += 1
        if i >= len(m) or m[i] == ';': continue
        e = item_end(m, i); n = m.count('\n', a.start(), e) + 1
        if n > 120: long.append((n, f, m.count('\n', 0, a.start()) + 1, a.group(1)))
long.sort(key=lambda x: (-x[0], x[1]))
print('== production functions over 120 lines:', len(long))
for n, f, l, name in long[:15]: print(f'{n:5} {f}:{l} {name}')
