import re,subprocess,sys,collections
R='rn'
files=[f for f in subprocess.check_output(['git','-C',R,'ls-files','server/*.ts','server.ts','shared/*.ts','scripts/*.ts','cli/*.ts'],text=True).split() if not re.search(r'(\.test\.ts$|/tests?/)',f)]
src={f:open(f'{R}/{f}').read() for f in files}
def camel(n):
    p=n.split('_'); return p[0]+''.join(x[:1].upper()+x[1:] for x in p[1:])
for l in open('pubdead.txt').read().split('\n'):
    if not l: continue
    loc,n=l.split()
    c=camel(n)
    calls=[];defs=[]
    for f,s in src.items():
        for i,line in enumerate(s.split('\n'),1):
            if re.search(rf'\b{c}\b',line, re.I if '_' in n else 0):
                if re.match(r'\s*(//|\*|/\*|import\b|export \{)',line): continue
                if re.search(rf'(function|const|let)\s+{c}\b',line,re.I) : defs.append(f'{f}:{i}')
                elif re.search(rf'\b{c}\s*\(',line,re.I): calls.append(f'{f}:{i}')
    print(f'{loc}\t{n}\tdefs={defs[:2]}\tcalls={len(calls)} {calls[:3]}')
