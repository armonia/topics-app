"""Every sleep inside a loop and every interval, in production Rust."""
import re, sys; sys.path.insert(0, '.')
from rustlex import *
import os; os.chdir('rn')
for f in prod_files('.', ['native', 'server-rs', 'desktop-tauri', 'services/hub', 'services/channels/src']):
    if '/bin/' in f or 'vendor' in f: continue
    s = strip_tests(open(f).read()); m = mask(s); lines = s.split('\n')
    for a in re.finditer(r'\b(tokio::time::interval(?:_at)?|time::interval(?:_at)?|(?<![\w:.])interval(?:_at)?)\s*\(|\b(?:tokio::time::|time::|thread::|std::thread::)?sleep(?:_until)?\s*\(', m):
        ok = 'interval' in a.group(0)
        for lp in re.finditer(r'\b(loop\s*\{|while\s[^{;]*\{|for\s[^{;]*\{)', m[:a.start()]):
            if item_end(m, m.find('{', lp.start())) > a.start(): ok = True
        line = m.count('\n', 0, a.start()) + 1
        if ok and not re.search(r'\bfn interval', lines[line-1]): print(f'{f}:{line}: {lines[line-1].strip()[:130]}')
