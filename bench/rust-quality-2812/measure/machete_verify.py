import re, subprocess, os
env = dict(os.environ, CARGO_TARGET_DIR=os.path.abspath('target'), CARGO_PROFILE_DEV_DEBUG='0', CARGO_PROFILE_TEST_DEBUG='0', CARGO_INCREMENTAL='0')
crate = None; todo = {}
for l in open('machete.txt'):
    m = re.match(r'.* -- \./(.*)/Cargo\.toml:', l)
    if m: crate = m.group(1); todo[crate] = []
    elif l.startswith('\t') and crate: todo[crate].append(l.strip())
    elif not l.strip(): crate = None
todo = {k: v for k, v in todo.items() if 'vendor' not in k}
ok = bad = 0
for d, deps in todo.items():
    p = f'rn/{d}/Cargo.toml'; s = open(p).read()
    for dep in deps:
        t = re.sub(rf'(?m)^{re.escape(dep)}\s*=.*\n', '', s, count=1)
        # feature lists may name the dependency
        open(p, 'w').write(t)
        r = subprocess.run(['cargo', 'check', '--all-targets', '-q'], cwd=f'rn/{d}', env=env, capture_output=True, text=True)
        good = r.returncode == 0 and t != s
        print(('removable ' if good else 'NEEDED    ') + f'{d} {dep}', flush=True); ok += good; bad += not good
        open(p, 'w').write(s)
    subprocess.run(['git', '-C', 'rn', 'checkout', '-q', '.'])
print('removable', ok, 'needed', bad)
