import tomllib, subprocess, collections, re
R = 'rn'
locks = [f for f in subprocess.check_output(['git', '-C', R, 'ls-files', '*Cargo.lock'], text=True).split('\n') if f]
def versions(sel):
    v = collections.defaultdict(set)
    for f in sel:
        for p in tomllib.load(open(f'{R}/{f}', 'rb'))['package']:
            if 'source' in p: v[p['name']].add(p['version'])
    return v
server = [f for f in locks if f.startswith(('native/', 'server-rs'))]
for label, sel in [('all locks', locks), ('server-rs + native', server), ('server-rs alone', ['server-rs/Cargo.lock'])]:
    v = versions(sel)
    multi = {n: s for n, s in v.items() if len(s) > 1}
    print(f'{label}: {len(sel)} lock files, {len(v)} external crates, {sum(map(len, v.values()))} name@version, {len(multi)} names in more than one version')
    print('   ', sorted(((len(s), n) for n, s in multi.items()), reverse=True)[:10])
direct = collections.defaultdict(set)
for f in subprocess.check_output(['git', '-C', R, 'ls-files', '*Cargo.toml'], text=True).split():
    if 'vendor' in f: continue
    d = tomllib.load(open(f'{R}/{f}', 'rb'))
    for k in ('dependencies', 'dev-dependencies', 'build-dependencies'):
        for n, s in d.get(k, {}).items():
            ver = s if isinstance(s, str) else s.get('version')
            if ver: direct[n].add(ver)
print('direct deps declared with different requirements:', {n: sorted(s) for n, s in direct.items() if len(s) > 1})
