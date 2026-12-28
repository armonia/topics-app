import json, sys, re; sys.path.insert(0, '.')
from rustlex import crate_of
r = json.load(open('jscpd/jscpd-report.json'))
g = {}
for c in r['duplicates']:
    key = re.sub(r'\s+', '', c['fragment'])
    s = g.setdefault(key, set())
    for f in ('firstFile', 'secondFile'): s.add((c[f]['name'], c[f]['start'], c[f]['end']))
rows = []
for k, v in g.items():
    sites = []
    for f, s, e in sorted(v):
        if sites and sites[-1][0] == f and s <= sites[-1][2]: sites[-1] = (f, sites[-1][1], max(e, sites[-1][2]))
        else: sites.append((f, s, e))
    if len({crate_of(f) for f, _, _ in sites}) < 2: continue
    n = max(e - s + 1 for _, s, e in sites)
    rows.append((n * (len(sites) - 1), len(sites), n, sites))
rows.sort(key=lambda x: (-x[0], x[3]))
# drop groups whose sites all overlap an already listed group
kept = []
for row in rows:
    if any(all(any(f == g2 and s <= e2 and s2 <= e for g2, s2, e2 in k[3]) for f, s, e in row[3]) for k in kept): continue
    kept.append(row)
print('statistics', r['statistics']['total'])
print('cross-crate groups', len(kept), 'redundant lines', sum(x[0] for x in kept))
for x in kept[:15]:
    print(f'{x[0]:4} lines = {x[2]}x{x[1]} ', ' | '.join(f"{f.replace('native/server-','n/')}:{s}" for f, s, e in x[3][:3]), '...' if x[1] > 3 else '')
