import json, glob, collections, subprocess, sys, re
fam = {}
help_ = subprocess.check_output(['clippy-driver', '-W', 'help'], text=True, cwd='rn/native')
for l in help_.split('\n'):
    m = re.match(r'\s*clippy::(correctness|suspicious|perf)\s+(.*)', l)
    if m:
        for n in m.group(2).split(','): fam[n.strip().removeprefix('clippy::').replace('-', '_')] = m.group(1)
for n in ('await_holding_lock', 'large_futures', 'redundant_clone'): fam[n] = n
seen = {}; rustc = collections.Counter()
for f in sorted(glob.glob('clippy/*.json')):
    d = f[7:-5]
    if 'vendor' in d: continue
    for l in open(f):
        j = json.loads(l)
        if j.get('reason') != 'compiler-message': continue
        msg = j['message']; code = (msg.get('code') or {}).get('code', ''); sp = [s for s in msg['spans'] if s['is_primary']]
        if not sp: continue
        path = sp[0]['file_name']
        if path.startswith('/'): 
            if '/rn/' not in path: continue
            path = path.split('/rn/')[1]
        else:
            base = j['manifest_path'].split('/rn/')[1].rsplit('/', 1)[0]; import os
            while base and not os.path.exists(f'rn/{base}/{path}'): base = base.rsplit('/', 1)[0] if '/' in base else ''
            path = f'{base}/{path}' if base else path
        key = (path, sp[0]['line_start'], sp[0]['column_start'], code)
        if code.startswith('clippy::'): seen[key] = fam.get(code[8:], 'other')
        elif msg['level'] == 'warning': rustc[(path, sp[0]['line_start'], code)] = 1
sys.path.insert(0, '.'); from rustlex import TEST_PATH, strip_tests, crate_of
cache = {}
def is_test(p, line):
    if TEST_PATH.search(p): return True
    if p not in cache: cache[p] = strip_tests(open('rn/' + p).read()).split('\n'), open('rn/' + p).read().split('\n')
    s, o = cache[p]
    return o[line-1].strip() != '' and s[line-1].strip() == ''
tot = collections.Counter(); prod = collections.Counter(); lint = collections.Counter(); crate = collections.Counter(); out = []
for (p, l, c, code), f in sorted(seen.items()):
    tot[f] += 1
    t = is_test(p, l)
    if not t: prod[f] += 1; crate[crate_of(p)] += 1
    lint[(f, code[8:], 'test' if t else 'prod')] += 1
    out.append(f'{f}\t{code[8:]}\t{"test" if t else "prod"}\t{p}:{l}')
print('all', sum(tot.values()), dict(tot)); print('production', sum(prod.values()), dict(prod))
print('per lint (production):', [(k[0], k[1], v) for k, v in lint.most_common() if k[2] == 'prod'])
print('per crate (production):', crate.most_common(8))
print('rustc warnings:', len(rustc), collections.Counter(k[2] for k in rustc).most_common(6))
open('clippy.tsv', 'w').write('\n'.join(out) + '\n')
