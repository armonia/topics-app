#!/usr/bin/env python3
"""The Rust front and the Bun server on the same requests and the same database.

    cargo build --manifest-path server-rs/Cargo.toml && bun install
    python3 native/gate/tests/live_parity.py              # parity, both doors and loopback
    python3 native/gate/tests/live_parity.py node-memory  # the server without Bun remembers a learned node, as Bun does

Starts `topics-server-rs` (which starts `bun server.ts` behind itself) in a
temporary home, seeds devices, grants and delegations with made-up tokens, and
sends every case twice: to the Rust front from a non-loopback address, and to
Bun with the same peer stated on the front's own channel, so that Bun decides
alone. A HOLE (Rust lets through what Bun refuses) exits 1. Needs a
non-loopback IPv4 address on this computer. Linux and macOS.
"""
import atexit, base64, hashlib, json, os, pathlib, signal, socket, sqlite3, subprocess, sys, tempfile, time

ROOT = pathlib.Path(__file__).resolve().parents[3]
BINARY = os.environ.get('TOPICS_SERVER_RS') or str(pathlib.Path(os.environ.get('CARGO_TARGET_DIR') or ROOT / 'server-rs/target') / 'debug/topics-server-rs')
WORK = pathlib.Path(tempfile.mkdtemp(prefix='gate-live-'))
S = str(WORK)

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]

def own_address():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(('192.0.2.1', 9))
        ip = s.getsockname()[0]
    if ip.startswith('127.'):
        sys.exit('no non-loopback IPv4 address: cannot act as a remote caller')
    return ip

IP = own_address()
FRONT, TUNNEL, SOLO = free_port(), free_port(), free_port()
for name in ('home', 'state', 'th'):
    (WORK / name).mkdir()
ENV = dict(os.environ, HOME=f'{S}/home', TOPICS_HOME=f'{S}/th', TOPICS_DATA_DIR=f'{S}/state', NO_TLS='1', SERVER_HOST='0.0.0.0',
           TOPICS_RUST_GATE='1', TOPICS_ALLOWED_ORIGINS='https://app.example.test', TOPICS_FRONT_ROOT=str(ROOT))
CHILDREN = []

def stop():
    for child in CHILDREN:
        try:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            pass

atexit.register(stop)

def start(port, log, **extra):
    env = dict(ENV, PORT=str(port), BUN_PORT=str(port), **extra)
    child = subprocess.Popen([BINARY], cwd=ROOT, env=env, stdout=open(WORK / log, 'w'), stderr=subprocess.STDOUT, start_new_session=True)
    CHILDREN.append(child)
    for _ in range(600):
        time.sleep(0.1)
        # The port is bound before Bun is up: the line comes when the front serves.
        if '[front] listening on' in (WORK / log).read_text(errors='replace'):
            return
        if child.poll() is not None:
            break
    sys.exit(f'the server did not start, see {WORK / log}')

start(FRONT, 'front.log', TOPICS_TUNNEL_HTTP_PORT=str(TUNNEL))
F = json.load(open(f'{S}/th/front-{FRONT}.json'))
BUN, SECRET = F['port'], F['secret']
db = sqlite3.connect(f'{S}/state/data/topics.db', timeout=20)
now = int(time.time() * 1000)
def h(t): return hashlib.sha256(t.encode()).hexdigest()
owner_person=db.execute('select person_id from installation_owners').fetchone()[0]
def reset():
    for t in ['devices','grants','node_devices','screen_devices','delegated_node_authorizations']:
        db.execute(f'delete from {t}')
    db.execute("delete from people where id='pg'")
    db.execute("insert into people(id,display_name,created_at,origin,rev,updated_at,show_profile,show_stats,show_email,show_followers,show_presence) values('pg','Guest',?, 'local',1,?,0,0,0,0,0)",(now,now))
    for name,person,seen,rev in [('owner',owner_person,now,None),('guest','pg',now,None),('node',owner_person,now,None),('screen',owner_person,now,None),('revoked',owner_person,now,now),('expired',owner_person,now-500*86400000,None),('orphan',None,now,None),('learn','pg',now,None)]:
        db.execute("insert into devices(id,name,token_hash,created_at,last_seen_at,revoked_at,role,person_id) values(?,?,?,?,?,?,'owner',?)",('d-'+name,name,h('tok-'+name),now-600*86400000,seen,rev,person))
    db.execute("insert into node_devices values('d-node',null,?, 'paired')",(now,))
    db.execute("insert into screen_devices values('d-screen',?)",(now,))
    db.execute("insert into grants(id,subject_type,subject_id,resource_type,resource_id,level,granted_at) values('g1','person','pg','task','t-shared','edit',?)",(now,))
    db.execute("insert into grants(id,subject_type,subject_id,resource_type,resource_id,level,granted_at) values('g2','person','pg','topic','top-shared','read',?)",(now,))
    db.commit()

def raw(address, data, timeout=10):
    s=socket.create_connection(address,timeout=timeout)
    try:
        s.sendall(data)
    except OSError: pass
    buf=b''
    try:
        while True:
            c=s.recv(65536)
            if not c: break
            buf+=c
            if b'\r\n\r\n' in buf:
                head,body=buf.split(b'\r\n\r\n',1)
                if head.startswith(b'HTTP/1.1 101'): break
                low=head.lower()
                if b'content-length:' in low:
                    n=int(low.split(b'content-length:')[1].split(b'\r\n')[0])
                    if len(body)>=n: break
                elif b'transfer-encoding: chunked' in low:
                    if body.endswith(b'0\r\n\r\n'): break
                elif head.split()[1] in (b'204',b'304'): break
    except OSError as e:
        if not buf: return ('ERR',type(e).__name__)
    s.close()
    if not buf: return ('CLOSED','')
    head=buf.split(b'\r\n\r\n')[0]
    status=head.split()[1].decode()
    body=buf[len(head)+4:]
    code=''
    try:
        i=body.index(b'{'); j=body.rindex(b'}'); o=json.loads(body[i:j+1]); code=o.get('code','') if isinstance(o,dict) else ''
    except Exception: pass
    acao=''
    for l in head.split(b'\r\n'):
        if l.lower().startswith(b'access-control-allow-origin:'): acao=l.split(b':',1)[1].strip().decode()
    return (status, code if isinstance(code,str) else '', acao)

def request(side, method, target, token=None, headers=(), host='192.0.2.2:18333', body=b'', door='main'):
    """`side` is `bun`, `rust` or `solo`; `door` is how the caller came in."""
    lines = [f'{method} {target} HTTP/1.1']
    if host is not None:
        lines.append(f'Host: {host}')
    if token:
        lines.append(f'Cookie: topics_device={token}')
    lines += list(headers)
    if body or method in ('POST', 'PUT', 'PATCH', 'DELETE'):
        lines.append(f'Content-Length: {len(body)}')
    lines.append('Connection: close')
    peer = '127.0.0.1' if door in ('loopback', 'tunnel') else IP
    if side == 'bun':
        lines = [l for l in lines if not l.lower().startswith('x-topics-front')]
        lines += [f'x-topics-front: {SECRET}', f'x-topics-front-peer: {peer}', f'x-topics-front-via: {"tunnel" if door == "tunnel" else "main"}', 'x-topics-front-scheme: http']
        address = ('127.0.0.1', BUN)
    else:
        port = SOLO if side == 'solo' else TUNNEL if door == 'tunnel' else FRONT
        address = (peer, port)
    return raw(address, ('\r\n'.join(lines) + '\r\n\r\n').encode('latin-1') + body)

def both(method, target, **k):
    out = []
    for side in ('bun', 'rust'):
        reset()
        r = request(side, method, target, **k)
        out.append((r, db.execute('select count(*) from node_devices').fetchone()[0]))
    return out

REFUSED = ('400', '401', '403', '431', '500', '502', 'CLOSED', 'ERR')

def run(name, cases, door='main'):
    holes, other, n = [], [], 0
    for tag, a, k in cases:
        (b, bs), (f, fs) = both(*a, door=door, **k)
        n += 1
        if b == f and bs == fs:
            continue
        # A one-time pairing code differs by construction.
        if b[0] == f[0] == '200' and a[1] == '/api/auth/pair/request':
            continue
        entry = (tag, a, str(k)[:90], b, f, bs, fs)
        (holes if b[0] in REFUSED and f[0] not in REFUSED else other).append(entry)
    print(f'{name}: {n} cases, {len(holes)} holes, {len(other)} other differences')
    for e in holes:
        print('  HOLE', str(e).replace(DT, '<token>'))
    shapes = {}
    for e in other:
        shapes.setdefault((e[0], e[3][:2], e[4][:2]), []).append(e)
    for shape, found in shapes.items():
        print('  other', shape, len(found), str(found[0][1])[:100])
    return holes

DT = json.load(open(f'{S}/th/daemon-state.json'))['token']

TOKENS=[None,'nonsense','tok-owner','tok-guest','tok-node','tok-screen','tok-revoked','tok-expired','tok-orphan']
ROUTES=[('GET','/api/version'),('GET','/api/topics'),('GET','/api/all-boards/tasks'),('GET','/api/tasks/t-shared'),('GET','/api/tasks/t-other'),('DELETE','/api/tasks/t-shared'),('PATCH','/api/tasks/t-shared'),
 ('GET','/api/topics/top-shared/messages'),('GET','/api/topics/top-x/messages'),('POST','/api/topics/top-shared/messages'),('GET','/api/nodes/runs/abc'),('POST','/api/nodes/runs'),('GET','/api/system/screen-data'),('POST','/api/auth/pair/start'),
 ('GET','/api/auth/devices'),('POST','/api/auth/pair/request'),('GET','/api/auth/session'),('POST','/api/auth/logout'),('GET','/api/auth/shared'),('GET','/media/x.png'),('GET','/uploads/x'),('GET','/preview/x'),('GET','/ws'),('GET','/api/nodes/delegated-runs/x'),('POST','/api/billing/webhook'),('POST','/api/nodes/primary/confirm')]
PATHS=['//api/topics','/api//topics','/api/./topics','/api/x/../topics','/api/%2e%2e/topics','/api/x/%2e%2e/topics','/x/..%2fapi/topics','/api%2ftopics','/API/topics','/Api/Topics','/api/topics/','/api/topics?x=1','\\api\\topics','/api\\topics',
 '/api/auth/pair/request/../../../topics','/api/auth/session/../devices','/api/auth/session%2f..%2fdevices','/api/auth/./devices','/api/tasks/t-shared/../t-other','/api/tasks/t-shared%2f..%2ft-other','/api/tasks/t-shared/%2e%2e/t-other','/api/tasks/t%2Dshared','/api/tasks/%zz','/api/tasks/%ff',
 '/ws/../api/topics','/media/../api/topics','/public/../api/topics','/%61pi/topics','/api/topics;x','/api/topics#x','/api/topics/top-shared/messages/../../../topics','http://192.0.2.2/api/topics','http://evil.example/api/topics','/api/tasks/t-shared%00','/api/all-boards/tasks/../../topics','.//api/topics','*','/api/.%2e/api/topics']
HOSTS=[None,'','192.0.2.2:18333','localhost','LOCALHOST:18333','127.0.0.1','[::1]:18333','::1','evil.example','evil.example.','app.example.test','APP.EXAMPLE.TEST.','x.local','x.ts.net','single','127.evil.example','[::ffff:127.0.0.1]','999.1.1.1','1.2.3','localhost.evil.example','a.localhost','#local','[','[]','evil.example:80@localhost','localhost:evil.example','0x7f.0.0.1','2130706433']
ORIGINS=['http://192.0.2.2:18333','http://192.0.2.2:9999','http://evil.example','null','','tauri://localhost','https://tauri.localhost','http://localhost:3332','http://localhost:18333','https://app.example.test','http://192.0.2.2.evil.example','http://[::1]:18333','file://','HTTP://192.0.2.2:18333','http://user@192.0.2.2:18333','http://evil.example@192.0.2.2','http://192.0.2.2:18333/path','http://192.0.2.2%2eevil','http://3221225986']

cases=[]
for t in TOKENS:
    for m,p in ROUTES: cases.append(('route',(m,p),dict(token=t)))
for t in [None,'tok-guest','tok-node','tok-owner']:
    for p in PATHS: cases.append(('path',('GET',p),dict(token=t)))
for t in ['tok-owner',None]:
    for ho in HOSTS: cases.append(('host',('GET','/api/version'),dict(token=t,host=ho)))
    for o in ORIGINS:
        for m,p in [('POST','/api/topics'),('GET','/ws')]:
            cases.append(('origin',(m,p),dict(token=t,headers=[f'Origin: {o}'])))
ws=['Upgrade: websocket','Connection: Upgrade','Sec-WebSocket-Version: 13','Sec-WebSocket-Key: '+base64.b64encode(b'0123456789abcdef').decode()]
for t in TOKENS:
    for p in ['/ws','/ws/terminal/x','/api/ws','/WS','/ws/../ws','//ws','/ws%2fx']:
        cases.append(('wsock',('GET',p),dict(token=t,headers=ws)))
        cases.append(('wsock-evil',('GET',p),dict(token=t,headers=ws+['Origin: http://evil.example'])))
for t in [None,'tok-guest','tok-owner']:
    for hd in [['X-Forwarded-For: 127.0.0.1'],['X-Forwarded-For: ::1','X-Real-IP: 127.0.0.1','CF-Connecting-IP: 127.0.0.1','Forwarded: for=127.0.0.1'],
               ['x-topics-front: abc','x-topics-front-peer: 127.0.0.1'],['x-topics-front-gate: {"method":"GET","path":"/api/topics","identity":{"role":"owner","deviceId":null}}'],
               ['Host: localhost'],['Host: evil.example'],['Origin: http://192.0.2.2:18333','Origin: http://evil.example'],
               ['Cookie: topics_device=tok-owner'],['Cookie: a=b'],['Authorization: Bearer x','Authorization: Bearer y'],['User-Agent: Topics/1.0 (node)'],['X-Topics-Delegated-Capability: c'],['X-Topics-Person-Signature: x'],['X-Topics-Passkey: x']]:
        for m,p in [('GET','/api/topics'),('POST','/api/topics'),('GET','/api/nodes/runs/x')]:
            cases.append(('headers',(m,p),dict(token=t,headers=hd)))
    for m in ['OPTIONS','HEAD','TRACE','CONNECT','PROPFIND','get','Post','FOO','M-SEARCH','PURGE']:
        for p in ['/api/topics','/api/tasks/t-shared','/api/system/screen-data']:
            cases.append(('method',(m,p),dict(token=t)))
for t in [None,'tok-guest','tok-revoked']:
    cases.append(('bigbody',('POST','/api/topics'),dict(token=t,body=b'x'*(3*1024*1024))))
    cases.append(('bighdr',('GET','/api/topics'),dict(token=t,headers=['X-Big: '+'a'*20000])))
    cases.append(('bighdr2',('GET','/api/topics'),dict(token=t,headers=['Cookie: z='+'a'*100000])))
for v in ['topics_device= tok-owner ','topics_device="tok-owner"',' topics_device =tok-owner','x=1;topics_device=tok-owner','topics_device=;topics_device=tok-owner','topics_device=tok-owner;topics_device=nonsense','topics_device=nonsense;topics_device=tok-owner','Topics_Device=tok-owner','topics_device=tok%2Downer','topics_device\t=\ttok-owner','topics_device=tok-owner\xa0','\xa0topics_device=tok-owner','topics_device=tok-owner\x85','topics_device=tok-revoked, topics_device=tok-owner']:
    cases.append(('cookie',('GET','/api/topics'),dict(headers=['Cookie: '+v])))

base_reset=reset
def reset():
    base_reset()
    for t in ['tasks','projects','orgs','org_members']:
        db.execute(f"delete from {t} where id like 'x%'" if t!='org_members' else "delete from org_members where org_id like 'x%'")
    ts='2026-01-01T00:00:00Z'
    for tid,prev,proj in [('x1','/media/shared.png','xp'),('x2','/media/a_b%c.png','xp'),('x3','/media/other.png','xq'),('x4','/media/aXbYc.png','xq'),('xdeny','/media/deny.png','board-1'),('xproj','/media/proj.png','board-1'),('xorg','/media/org.png','xr'),('xé','/media/é.png','xr')]:
        db.execute("insert into tasks(id,project_id,text,status,priority,kanban_order,created_at,updated_at,preview_image) values(?,?,?,'todo',1,1,?,?,?)",(tid,proj,'t',ts,ts,prev))
    db.execute("insert into orgs(id,name,created_at,origin,rev,updated_at) values('xorg1','o',1,'local',1,1)")
    db.execute("insert into org_members(org_id,person_id,role,joined_at,rev,updated_at) values('xorg1','pg','member',1,1,1)")
    for gid,st,sid,rt,rid,lv in [('a','person','pg','task','x1','read'),('b','person','pg','task','x2','read'),('c','person','pg','project','board-1','read'),('d','person','pg','task','xdeny','deny'),('e','org','xorg1','task','xorg','read'),('f','device','d-guest','task','xé','read')]:
        db.execute("insert into grants(id,subject_type,subject_id,resource_type,resource_id,level,granted_at) values(?,?,?,?,?,?,1)",(gid,st,sid,rt,rid,lv))
    for i,(cred,exp,rv) in enumerate([('dc-ok',None,None),('dc-exp',now-1000,None),('dc-future',now+3600000,None),('dc-rev',None,now)]):
        db.execute("insert into delegated_node_authorizations values(?,?,?,null,'d-owner','m','r','mod','e',1,1,1,?,1,?,?,null)",(f'z{i}',f'cap{i}',h(cred),owner_person,exp,rv))
    db.commit()
cases2=[]
for a in [f'Bearer {DT}',f'bearer {DT}',f'BEARER {DT}',DT,f'Bearer  {DT}',f'Bearer\t{DT}',f'Bearer\xa0{DT}',f'Bearer{DT}',f'Basic {DT}',f'Bearer {DT} ',f'Bearer {DT}x',f'Bearer {DT[:-1]}',f'Bearer {DT.upper()}','Bearer ','Bearer',f'Bearer {DT}, Bearer {DT}']:
    for tok in [None,'tok-guest','tok-revoked','nonsense']:
        cases2.append(('daemon',('GET','/api/topics'),dict(token=tok,headers=['Authorization: '+a])))
for cred,cap in [('dc-ok','cap0'),('dc-ok','cap1'),('dc-ok',''),('dc-ok',None),('dc-exp','cap1'),('dc-future','cap2'),('dc-rev','cap3'),('tok-owner','cap0')]:
    hd=[] if cap is None else ['X-Topics-Delegated-Capability: '+cap]
    for m,p in [('POST','/api/nodes/delegated-runs'),('GET','/api/nodes/delegated-runs/r1'),('DELETE','/api/nodes/delegated-runs/r1'),('GET','/api/nodes/delegated-runs/r1/bundle'),('GET','/api/topics'),('GET','/api/version'),('GET','/ws'),('GET','/api/tasks/x1'),('POST','/api/auth/logout')]:
        cases2.append(('delegated',(m,p),dict(token=cred,headers=hd)))
ids=['x1','x2','x3','x4','xdeny','xproj','xorg','x%C3%A9','x%31','x1%2F..%2Fx3','x1%00','%','%C0%AF','..','x1/../x3']
for tok in ['tok-guest','tok-owner','tok-learn']:
    for i in ids:
        for m,p in [('GET',f'/api/tasks/{i}'),('PATCH',f'/api/tasks/{i}'),('POST',f'/api/tasks/{i}/comments'),('DELETE',f'/api/tasks/{i}/comments')]:
            cases2.append(('grant',(m,p),dict(token=tok)))
for f in ['shared.png','a_b%25c.png','a_b%c.png','aXbYc.png','other.png','%25','_','%25.png','png','g','.png','deny.png','proj.png','org.png','%C3%A9.png','xx/shared.png','%2Fshared.png','shared.png%00','../media/other.png','%2e%2e%2fother.png','%5C%25']:
    cases2.append(('media',('GET','/media/'+f),dict(token='tok-guest')))
for t in ['tok-guest','tok-owner','tok-orphan','tok-learn','tok-node']:
    for ua in ['Topics/1.0 (node)','Topics/1 ()','Topics/ (x)','topics/1 (x)','Topics/1.0(x)','Topics/1\xa0(x) (y)']:
        cases2.append(('learn',('GET','/api/nodes/runs/zz'),dict(token=t,headers=['User-Agent: '+ua])))

def node_memory():
    """A node credential paired before the scope existed is learned on its first run call."""
    agent = ['User-Agent: Topics/1.0 (node)']
    seen = {}
    for side in ('bun', 'solo'):
        if side == 'solo':
            # The server without Bun is a whole server: it takes the home only once the first one is gone.
            stop()
            # The lock of the Bun just killed: nobody reaps it here, and a zombie still answers as alive.
            (WORK / 'th/daemon-process.lock').unlink(missing_ok=True)
            start(SOLO, 'solo.log', TOPICS_RUST_SOLO='1')
        reset()
        db.execute("update devices set person_id=? where id='d-learn'", (owner_person,))
        db.commit()
        request(side, 'GET', '/api/nodes/runs/zz', token='tok-learn', headers=agent)
        then = request(side, 'GET', '/api/all-boards/tasks', token='tok-learn')
        marked = db.execute("select count(*) from node_devices where device_id='d-learn'").fetchone()[0]
        print(f'{side}: after one run call as a node, the board without the agent header -> {then[:2]}, node rows {marked}')
        seen[side] = then[0]
    return seen['solo'] == seen['bun']

# DIVERGENCE ON PURPOSE from a Bun older than #5405: a guest marked as a node keeps the guest
# rules. Such a Bun opens the node routes to it, this server never does.
def guest_node():
    out = []
    for side in ('bun', 'rust'):
        reset()
        db.execute("insert into node_devices values('d-guest',null,?, 'learned')", (now,))
        db.commit()
        out.append(request(side, 'GET', '/api/nodes/runs/abc', token='tok-guest')[:2])
    print(f'guest marked as node: bun {out[0]}, rust {out[1]} (Bun before #5405 applies the node scope to it)')
    return [] if out[1] == ('403', 'guest_forbidden') else [('guest-node', out)]

if sys.argv[1:] == ['node-memory']:
    ok = node_memory()
    print('OK' if ok else 'DEFECT: the server without Bun does not remember a learned node')
    sys.exit(0 if ok else 1)

found = run('main door, remote peer', cases + cases2)
found += run('tunnel door', cases + cases2, 'tunnel')
found += run('loopback', cases, 'loopback')
found += guest_node()
sys.exit(1 if found else 0)
