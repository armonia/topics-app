import os, sys; sys.path.insert(0, '.')
from rustlex import *
root, out = sys.argv[1], sys.argv[2]
n = lines = 0
for f in prod_files(root, ['native', 'server-rs']):
    s = strip_tests(open(f'{root}/{f}').read())
    os.makedirs(os.path.dirname(f'{out}/{f}'), exist_ok=True); open(f'{out}/{f}', 'w').write(s); n += 1; lines += sum(1 for l in s.split('\n') if l.strip())
print('files', n, 'non-blank production lines', lines)
