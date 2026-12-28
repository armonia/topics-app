import sys, re, collections; sys.path.insert(0, '.')
from rustlex import *
R = 'rn'
files = [f for f in prod_files(R, ['native', 'server-rs']) if not re.search(r'/bin/|bun-glob|/src/parity', f)]
def fns(m):
    for a in re.finditer(r'\b(async\s+)?(?:unsafe\s+)?fn\s+(\w+)', m):
        i = a.end(); d = 0
        while i < len(m) and not (d == 0 and m[i] in '{;'):
            d += {'(': 1, '[': 1, ')': -1, ']': -1}.get(m[i], 0); i += 1
        if i >= len(m) or m[i] == ';': continue
        yield bool(a.group(1)), a.group(2), i, item_end(m, i)
def spawn_blocking_spans(m):
    out = []
    for a in re.finditer(r'\b(spawn_blocking|block_in_place|thread::spawn|std::thread::Builder|off_the_loop|read_blocking|write_blocking|\.read|\.write|\.db|\.thread|\.thread_write)\b(?=\s*\()', m):
        i = m.find('(', a.end())
        if i >= 0: out.append((i, item_end(m, i)))
    return out
BLOCK = re.compile(r'\bstd::fs::\w+\(|(?<![\w:])fs::(?:read|read_to_string|read_dir|write|metadata|create_dir_all|canonicalize|copy|remove_\w+|rename|symlink_metadata)\(|\bFile::(?:open|create)\(|\bstd::process::Command\b|\bstd::thread::sleep\b|\.prepare(?:_cached)?\(|\.query_row\(|\.execute(?:_batch)?\(\s*["&]|\bConnection::open')
QUERY = re.compile(r'\.prepare(?:_cached)?\(|\.query_row\(|\.query_map\(|\.execute(?:_batch)?\(|\.query\(\s*[\[(r]')
blocking, inloop = [], []
cnt = collections.Counter(); perc = collections.Counter(); percc = collections.Counter()
for f in files:
    src = open(f'{R}/{f}').read(); s = strip_tests(src); m = mask(s)
    ln = lambda i: m.count('\n', 0, i) + 1
    aliased = bool(re.search(r'use tokio::(fs\b|\{[^}]*\bfs\b)', m))
    cr = crate_of(f)
    n = len(re.findall(r'\.prepare\(', m)); cnt['prepare'] += n; perc[cr] += n
    n = len(re.findall(r'\.prepare_cached\(', m)); cnt['prepare_cached'] += n; percc[cr] += n
    cnt['query_row'] += len(re.findall(r'\.query_row\(', m))
    sp = spawn_blocking_spans(m)
    for is_async, name, a, b in fns(m):
        if not is_async: continue
        cnt['async fn'] += 1
        for h in BLOCK.finditer(m, a, b):
            if any(x <= h.start() < y for x, y in sp): continue
            t = h.group(0)
            if aliased and t.startswith('fs::'): continue
            kind = 'sqlite' if re.search(r'prepare|query_row|execute|Connection', t) else ('process' if 'Command' in t else 'sleep' if 'sleep' in t else 'fs')
            blocking.append((kind, f, ln(h.start()), name))
    seen = set()
    for a in re.finditer(r'\b(for\s+[^{;]+?\s+in\s|while\s|loop\s*\{)', m):
        i = m.find('{', a.start()); 
        if i < 0: continue
        e = item_end(m, i)
        for h in QUERY.finditer(m, i, e):
            if h.start() not in seen: seen.add(h.start()); inloop.append((f, ln(h.start()), ln(a.start()), h.group(0).strip('(. ')))
print(dict(cnt))
print('== prepare/prepare_cached per crate'); print([(c, perc[c], percc[c]) for c, _ in (perc + percc).most_common(10)])
RAW = re.compile(r'\b(spawn_blocking|block_in_place|thread::spawn|std::thread::Builder)\b')
raw = 0
for f in files:
    m = mask(strip_tests(open(f'{R}/{f}').read()))
    spans = [(i, item_end(m, i)) for i in (m.find('(', a.end()) for a in RAW.finditer(m)) if i >= 0]
    aliased = bool(re.search(r'use tokio::(fs\b|\{[^}]*\bfs\b)', m))
    for is_async, name, a, b in fns(m):
        if is_async:
            raw += sum(1 for h in BLOCK.finditer(m, a, b) if not any(x <= h.start() < y for x, y in spans) and not (aliased and h.group(0).startswith('fs::')))
print('== same count, excluding only spawn_blocking / block_in_place / threads:', raw)
by = collections.Counter(k for k, *_ in blocking)
print('== blocking calls textually inside async fn, outside spawn_blocking:', len(blocking), dict(by))
print(collections.Counter(crate_of(f) for _, f, _, _ in blocking).most_common(10))
open('blocking.txt', 'w').write('\n'.join(f'{k}\t{f}:{l}\t{n}' for k, f, l, n in blocking) + '\n')
print('== statements inside a loop body:', len(inloop))
print(collections.Counter(crate_of(x[0]) for x in inloop).most_common(10))
open('inloop.txt', 'w').write('\n'.join(f'{f}:{l}\tloop@{a}\t{q}' for f, l, a, q in inloop) + '\n')
