"""Shared Rust lexing: mask strings/comments, blank #[cfg(test)] items, keep line numbers."""
import re, subprocess, sys

def mask(src):
    """Same length as src; comments and string/char contents replaced by spaces."""
    out = list(src); i = 0; n = len(src)
    def blank(a, b):
        for k in range(a, b):
            if out[k] != '\n': out[k] = ' '
    while i < n:
        c = src[i]
        if src.startswith('//', i):
            j = src.find('\n', i); j = n if j < 0 else j; blank(i, j); i = j
        elif src.startswith('/*', i):
            d = 1; j = i + 2
            while j < n and d:
                if src.startswith('/*', j): d += 1; j += 2
                elif src.startswith('*/', j): d -= 1; j += 2
                else: j += 1
            blank(i, j); i = j
        elif (m := re.compile(r'b?c?r(#*)"').match(src, i)) and (i == 0 or not (src[i-1].isalnum() or src[i-1] == '_')):
            end = '"' + m.group(1); j = src.find(end, m.end()); j = n if j < 0 else j
            blank(m.end(), j); i = j + len(end)
        elif c == '"':
            j = i + 1
            while j < n and src[j] != '"': j += 2 if src[j] == '\\' else 1
            blank(i + 1, j); i = j + 1
        elif c == "'":
            m = re.compile(r"'(\\(u\{[0-9a-fA-F]+\}|x..|.)|[^\\'\n])'").match(src, i)
            if m: blank(i + 1, m.end() - 1); i = m.end()
            else: i += 1
        else: i += 1
    return ''.join(out)

def item_end(m, i):
    """Index after the item starting at i: its matching brace, or ';' / ',' at depth 0."""
    d = 0; n = len(m)
    while i < n:
        c = m[i]
        if c in '([{': d += 1
        elif c in ')]}':
            d -= 1
            if d < 0: return i
            if d == 0 and c == '}': return i + 1
        elif d == 0 and c == ';': return i + 1
        i += 1
    return n

def strip_tests(src):
    m = mask(src); out = list(src)
    if re.search(r'#!\[cfg\(test\)\]', m): return '\n' * src.count('\n')
    for a in re.finditer(r'#\[(cfg\((all\()?test\b[^\]]*|test|tokio::test[^\]]*)\]', m):
        if out[a.start()] == ' ' and src[a.start()] != ' ': continue
        j = a.end()
        while True:  # skip further attributes
            mm = re.compile(r'\s*#\[').match(m, j)
            if not mm: break
            d = 1; j = mm.end()
            while d: d += {'[': 1, ']': -1}.get(m[j], 0); j += 1
        e = item_end(m, j)
        for k in range(a.start(), e):
            if out[k] != '\n': out[k] = ' '
    return ''.join(out)

TEST_PATH = re.compile(r'(^|/)(tests|benches|examples|golden|goldens|fixtures|testdata)(/|$)|(^|/)(tests?|.*_tests?|test_support|.*_test_support|testkit)\.rs$')

def prod_files(root, prefixes):
    files = subprocess.check_output(['git', '-C', root, 'ls-files', '--', *prefixes], text=True).split('\n')
    files = [f for f in files if f.endswith('.rs') and not TEST_PATH.search(f)]
    # modules declared under #[cfg(test)] in another file
    skip = set()
    import os
    for f in files:
        s = open(f'{root}/{f}').read()
        for a in re.finditer(r'#\[cfg\((?:all\()?test\b[^\]]*\]\s*(?:#\[path\s*=\s*"([^"]+)"\]\s*)?(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;', s):
            d = os.path.dirname(f); stem = os.path.basename(f)[:-3]
            if a.group(1): skip.add(os.path.normpath(f'{d}/{a.group(1)}'))
            else:
                base = d if stem in ('lib', 'main', 'mod') else f'{d}/{stem}'
                skip |= {f'{base}/{a.group(2)}.rs', f'{base}/{a.group(2)}/mod.rs'}
    pref = {s[:-3] if not s.endswith('/mod.rs') else s[:-7] for s in skip}
    return [f for f in files if f not in skip and not any(f.startswith(p + '/') for p in pref)]

def crate_of(f):
    m = re.match(r'(native/server-landing/bun-glob|native/(?:gate|turn-host|server-[\w-]+)|server-rs|desktop-tauri/[\w-]+|services/[\w-]+|tools/\w+)/', f)
    return m.group(1) if m else 'native'
