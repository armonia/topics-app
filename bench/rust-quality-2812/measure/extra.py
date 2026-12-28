import os, re, subprocess, sys; sys.path.insert(0, '.')

# Counts quoted in the report: repeated helpers over the production sources (prod/),
# local lint settings over the checkout (rn/).
names = ('truthy', 'quiet_skip', 'js_trim', 'js_string')
files = [os.path.join(d, f) for d, _, fs in os.walk('prod') for f in fs if f.endswith('.rs')]
src = {f: open(f).read() for f in files}
for n in names:
    print(f'fn {n}', sum(len(re.findall(rf'\bfn {n}\b', s)) for s in src.values()))
js = [f for f in files if re.fullmatch(r'(js|jsval|jsish|js_\w+)\.rs', os.path.basename(f))]
print('js helper files', len(js), 'non-blank lines', sum(1 for f in js for l in src[f].split('\n') if l.strip()))
git = lambda *a: subprocess.check_output(['git', '-C', 'rn', *a], text=True).split('\n')[:-1]
print('native crates with their own [profile]', len(git('grep', '-l', r'^\[profile', '--', 'native/**/Cargo.toml')))
per = {}
for l in git('grep', '-nE', r'#!?\[(cfg_attr\([^]]*)?allow\([^]]*dead_code', '--', '*.rs'):
    k = '/'.join(l.split('/')[:2]); per[k] = per.get(k, 0) + 1
print('allow(dead_code) top', sorted(per.items(), key=lambda x: (-x[1], x[0]))[:2])
