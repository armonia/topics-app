import sys, re, collections; sys.path.insert(0, '.')
from rustlex import *
import subprocess
R = 'rn'
allf = [f for f in subprocess.check_output(['git', '-C', R, 'ls-files', '*.rs'], text=True).split('\n') if f and 'vendor' not in f]
prod = set(prod_files(R, ['native', 'server-rs']))
words_all = collections.Counter(); words_prod = collections.Counter(); crates = collections.defaultdict(set); defs = []
for f in allf:
    src = open(f'{R}/{f}').read(); m = mask(src)
    s = mask(strip_tests(src)) if f in prod else ''
    for w in re.findall(r'\b\w+\b', m): words_all[w] += 1; crates[w].add(crate_of(f))
    for w in re.findall(r'\b\w+\b', s): words_prod[w] += 1
    # names used from attributes such as #[serde(default = "name")]
    for w in re.findall(r'(?:default|with|serialize_with|deserialize_with|skip_serializing_if|value_parser)\s*=\s*"(?:\w+::)*(\w+)"', src): words_all[w] += 1; words_prod[w] += 1
    if f in prod:
        for a in re.finditer(r'\bpub(?:\(crate\)|\(super\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+(\w+)', s):
            defs.append((a.group(1), f, s.count('\n', 0, a.start()) + 1, a.group(0).startswith('pub ') ))
ndef = collections.Counter(d[0] for d in defs)
dead = [d for d in defs if words_all[d[0]] == 1]
testonly = [d for d in defs if words_all[d[0]] > 1 and words_prod[d[0]] <= ndef[d[0]]]
local = [d for d in defs if d[3] and words_all[d[0]] > 1 and crates[d[0]] == {crate_of(d[1])}]
print('pub/pub(crate) fn in production', len(defs))
print('never named anywhere else', len(dead), collections.Counter(crate_of(d[1]) for d in dead).most_common(6))
print('named only by tests', len(testonly), collections.Counter(crate_of(d[1]) for d in testonly).most_common(6))
print('`pub` but named only inside its crate', len(local))
open('pubdead.txt', 'w').write('\n'.join(f'{f}:{l} {n}' for n, f, l, _ in dead) + '\n')
open('pubtest.txt', 'w').write('\n'.join(f'{f}:{l} {n}' for n, f, l, _ in testonly) + '\n')
