import json, re, glob
h = open(glob.glob('target-rel/cargo-timings/cargo-timing-*.html')[0]).read()
u = json.loads(re.search(r'const UNIT_DATA = (\[.*?\]);\n', h, re.S).group(1))
u.sort(key=lambda x: -x['duration'])
own = [x for x in u if x['name'].startswith('topics')]
total = sum(x['duration'] for x in u)
print('units', len(u), 'cpu-seconds', round(total), 'own crates', len(own), 'own cpu-seconds', round(sum(x['duration'] for x in own)))
for x in u[:14]: print(f"{x['duration']:6.0f}s start {x['start']:5.0f}  {x['name']} {x.get('target','')}")
last = max(u, key=lambda x: x['start'] + x['duration']); print('end', round(last['start'] + last['duration']), last['name'])
