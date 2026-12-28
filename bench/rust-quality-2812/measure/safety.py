import sys, re, collections; sys.path.insert(0, '.')
from rustlex import *
R = 'rn'
files = [f for f in prod_files(R, ['native', 'server-rs', 'desktop-tauri', 'services']) if 'vendor' not in f and '/bin/' not in f or f.endswith('src/main.rs') and 'vendor' not in f]
tot = collections.Counter(); per = collections.defaultdict(collections.Counter); ext = []; unsafe = []
EXT = re.compile(r'header|query|body|param|request|req\.|frame|payload|input|serde_json|from_str|from_slice|split|parse\(|args\b|env::var|stdin|read_line|recv')
for f in files:
    src = open(f'{R}/{f}').read(); s = strip_tests(src); m = mask(s); lines = s.split('\n')
    for kind, rx in [('unwrap', r'\.unwrap\(\)'), ('expect', r'\.expect\('), ('panic', r'\b(panic|unreachable|todo|unimplemented)!'), ('unsafe', r'\bunsafe\s*(\{|fn|impl|extern)')]:
        for a in re.finditer(rx, m):
            l = m.count('\n', 0, a.start()) + 1
            tot[kind] += 1; per[kind][crate_of(f)] += 1
            if kind == 'unsafe': unsafe.append(f'{f}:{l}')
            elif EXT.search(' '.join(lines[max(0, l-3):l])): ext.append(f'{f}:{l}: {lines[l-1].strip()[:140]}')
print('production .rs files', len(files))
for k in ['unwrap', 'expect', 'panic', 'unsafe']: print(k, tot[k], per[k].most_common(6))
print('unwrap/expect/panic near external-input words:', len(ext))
open('ext.txt', 'w').write('\n'.join(ext) + '\n'); open('unsafe.txt', 'w').write('\n'.join(unsafe) + '\n')
