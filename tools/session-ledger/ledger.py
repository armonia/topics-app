#!/usr/bin/env python3
"""session-ledger: one row per coding-agent session (Claude Code, Codex, Muse, jcode).

Keeps tasks from getting lost between sessions: who asked for what, where, how it ended
(quota limit, API error, interrupted, ok) and the command to resume it.
Read-only on the session files. Everything stays local: state lives under the configured
state directory, never in a repository.

  ledger.py scan --from 2026-10-01 [--to 2026-10-07T12:00] --out FILE.jsonl
  ledger.py skeleton SESSION_ID [--width 400]
  ledger.py handoff SESSION_ID
  ledger.py sweep [--days 3] [--dry-run]
  ledger.py check [--days 3]
  ledger.py unanswered [--hours 24] [--at 'YYYY-MM-DD HH:MM']

Configuration: ~/.topics/session-ledger/config.json (override the path with the
SESSION_LEDGER_CONFIG environment variable). Every key is optional; see README.md.
"""
import argparse
import glob
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from multiprocessing import Pool
from pathlib import Path

HOME = str(Path.home())

# Quota messages seen in real transcripts: Claude Code "You've hit your weekly limit",
# proxies reporting "out of extra usage", Codex "You've hit your usage limit".
LIMIT_RE = re.compile(r"hit your (weekly |session |5-hour |daily |usage )?limit|usage limit|out of extra usage"
                      r"|rate.?limit(ed)?\b|limit reached|quota exceeded|\b429\b", re.I)
# Synthetic user turns that are not real requests.
NOISE_RE = re.compile(r'^\s*(<command-|<local-command|<system-reminder>|Caveat:|\[Request interrupted|<task-notification>)')
# Absolute paths under the current user's home, used to guess which repo a session worked on.
PATH_RE = re.compile(re.escape(HOME) + r'/[^\s"\'\\]+')

DEFAULT_CONFIG = {
    # Where the sweep remembers which sessions already got a card.
    'state_dir': '~/.topics/session-ledger/state',
    # Fallback board for sessions that touched no repo with a board. Never register your
    # home directory as a Topics project: its path would join the file allowlist.
    'inbox_dir': '~/.topics/session-ledger/inbox',
    # Where each harness keeps its sessions.
    'session_dirs': {
        'claude': '~/.claude/projects',
        'codex': '~/.codex/sessions',
        'muse': '~/.local/share/muse/sessions',
        'jcode': '~/.jcode/sessions',
    },
    # Working directories of your own assistant agents: classed "agent" and never carded.
    'agent_dirs': [],
    # Local Topics API used by sweep and check to create and read board cards.
    'topics': {'url': 'https://localhost:3333', 'ca_file': None},
    # Detector for chat messages left without a reply. Off by default: it needs a
    # SQLite database of agent chat transcripts, which most setups do not have.
    'unanswered': {
        'enabled': False,
        'db_path': None,
        'owner_sender_ids': [],          # empty = any non-empty sender id counts as the owner
        'meta_key': '__meta',            # key of the sender metadata inside each message
        'silent_tokens': ['NO_REPLY', 'HEARTBEAT_OK'],
        'grace_minutes': 20,
        'board_path': None,              # project path of the board for these cards; None = inbox
        'notify': True,                  # also raise a macOS notification
    },
}

_CONFIG = None


def _merge(base, over):
    out = dict(base)
    for k, v in (over or {}).items():
        out[k] = _merge(base[k], v) if isinstance(base.get(k), dict) and isinstance(v, dict) else v
    return out


def config_path():
    return Path(os.environ.get('SESSION_LEDGER_CONFIG') or Path.home() / '.topics' / 'session-ledger' / 'config.json')


def reload_config():
    """Reads the config file (missing or unreadable = defaults) and caches it."""
    global _CONFIG
    try:
        user = json.loads(config_path().read_text())
    except (OSError, ValueError):
        user = {}
    _CONFIG = _merge(DEFAULT_CONFIG, user if isinstance(user, dict) else {})
    return _CONFIG


def cfg():
    return _CONFIG or reload_config()


def path_of(value):
    return os.path.expanduser(value)


def ts_of(s):
    """ISO string, epoch s/ms/us -> aware datetime (None when unreadable)."""
    if s is None:
        return None
    try:
        if isinstance(s, (int, float)):
            x = float(s)
            x = x / 1e6 if x > 1e14 else x / 1e3 if x > 1e11 else x
            return datetime.fromtimestamp(x, timezone.utc)
        return datetime.fromisoformat(str(s).replace('Z', '+00:00'))
    except Exception:
        return None


def clip(t, n=280):
    t = re.sub(r'\s+', ' ', t or '').strip()
    return t if len(t) <= n else t[:n] + '...'


def under(path, base):
    base = base.rstrip('/')
    return path == base or path.startswith(base + '/')


def klass(cwd):
    c = cwd or ''
    if any(under(c, path_of(d)) for d in cfg()['agent_dirs']):
        return 'agent'
    if c.startswith(('/private/', '/tmp/', HOME + '/.jcode/scratch')) or 'scratch' in c:
        return 'tmp'
    if c.startswith(HOME + '/.topics/worktrees'):
        return 'worktree'
    return 'work'


def end_reason(last_assistant, had_error, aborted):
    if last_assistant and len(last_assistant) < 400 and LIMIT_RE.search(last_assistant):
        return 'limit'
    if had_error and LIMIT_RE.search(had_error):
        return 'limit'
    if had_error:
        return 'error'
    if aborted:
        return 'interrupted'
    return 'ok'


def rec(harness, sid, cwd, start, end, prompts, last_assistant, reason, resume, extra=None):
    r = dict(harness=harness, id=sid, cwd=cwd, klass=klass(cwd), start=start.isoformat() if start else None,
             end=end.isoformat() if end else None, user_turns=len(prompts),
             first_prompt=clip(prompts[0]) if prompts else '', last_prompt=clip(prompts[-1]) if prompts else '',
             last_assistant=clip(last_assistant, 400), end_reason=reason, resume=resume)
    if extra:
        r.update(extra)
    return r


def read_lines(path):
    with open(path, errors='ignore') as f:
        yield from f


def read_json(path):
    with open(path, errors='ignore') as f:
        return json.load(f)


def join_text(content):
    """Text of a content value that is either a string or a list of {text} blocks."""
    if isinstance(content, list):
        return ' '.join(x.get('text', '') for x in content if isinstance(x, dict))
    return content or ''


# ------------------------------------------------------------------ Claude Code

def cc_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        if any(isinstance(x, dict) and x.get('type') == 'tool_result' for x in content):
            return None
        return ' '.join(x.get('text', '') for x in content if isinstance(x, dict) and x.get('type') == 'text')
    return None


def scan_cc(path):
    prompts, last_a, err, cwd, entrypoint, start, end = [], '', None, None, None, None, None
    for line in read_lines(path):
        try:
            o = json.loads(line)
        except Exception:
            continue
        t = o.get('type')
        if t not in ('user', 'assistant'):
            continue
        ts = ts_of(o.get('timestamp'))
        if ts:
            start = start or ts
            end = ts
        cwd = cwd or o.get('cwd')
        entrypoint = entrypoint or o.get('entrypoint')
        msg = o.get('message') or {}
        if t == 'user' and not o.get('isMeta') and not o.get('isSidechain'):
            tx = cc_text(msg.get('content'))
            if tx and not NOISE_RE.match(tx):
                prompts.append(tx)
        else:
            tx = cc_text(msg.get('content'))
            if tx:
                last_a = tx
            if o.get('isApiErrorMessage'):
                err = tx or 'api error'
            elif tx:
                err = None  # an error followed by a normal answer is a recovered error
    if not prompts:
        return None
    sid = os.path.basename(path)[:-len('.jsonl')]
    # For Claude Code a quota limit arrives ONLY as a synthetic API error message
    # (isApiErrorMessage), which `err` already holds. The free text of an answer is not
    # inspected: a session answering "blocked by a rate limit" (the title Topics asks for
    # on a limit card) would count as dead on the limit, make a new card whose title
    # restarted the same loop.
    return rec('claude', sid, cwd, start, end, prompts, last_a, end_reason('', err, False),
               f'cd {cwd} && claude --resume {sid}', {'entrypoint': entrypoint})


# ------------------------------------------------------------------ Codex

# Prompts that Codex injects by itself are not user requests.
CODEX_INJECTED = ('<environment_context>', '# AGENTS.md', '<user_instructions>')


def scan_codex(path):
    prompts, last_a, err, cwd, source, start, end, aborted = [], '', None, None, None, None, None, False
    sid = None
    for line in read_lines(path):
        try:
            o = json.loads(line)
        except Exception:
            continue
        ts = ts_of(o.get('timestamp'))
        if ts:
            start = start or ts
            end = ts
        t, p = o.get('type'), o.get('payload') or {}
        pt = p.get('type')
        if t == 'session_meta':
            sid = p.get('id')
            cwd = cwd or p.get('cwd')
            src = p.get('source')
            source = src if isinstance(src, str) else json.dumps(src)[:60] if src else None
        elif t == 'turn_context':
            cwd = cwd or p.get('cwd')
        elif t == 'event_msg':
            if pt == 'user_message':
                if p.get('message'):
                    prompts.append(p['message'])
            elif pt == 'item_completed':
                it = p.get('item') or {}
                tx = join_text(it.get('content')) or it.get('text') or ''
                if it.get('type') == 'UserMessage' and tx:
                    prompts.append(tx)
                elif it.get('type') == 'AgentMessage' and tx:
                    last_a = tx
            elif pt == 'agent_message':
                if p.get('message'):
                    last_a = p['message']
            elif pt == 'task_complete':
                if p.get('last_agent_message'):
                    last_a = p['last_agent_message']
                err, aborted = None, False
            elif pt in ('error', 'stream_error'):
                err = p.get('message') or 'error'
            elif pt == 'turn_aborted':
                aborted = True
    if not prompts or not sid:
        return None
    prompts = [x for x in prompts if not x.lstrip().startswith(CODEX_INJECTED)] or prompts
    return rec('codex', sid, cwd, start, end, prompts, last_a, end_reason(last_a, err, aborted),
               f'cd {cwd} && codex resume {sid}', {'source': source})


# ------------------------------------------------------------------ Muse

def scan_muse(path):
    sid = os.path.basename(os.path.dirname(path))
    prompts, last_a, cwd, root, model = [], '', None, None, None
    term, reason, exit_reason = None, None, None
    for line in read_lines(path):
        if '"payload_type"' not in line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        pt, p = o.get('payload_type'), o.get('payload') or {}
        if pt == 'runtime.session.metadata':
            r = p.get('record') or {}
            cwd = cwd or r.get('workspace_root')
            model = r.get('model_id')
        elif pt == 'runtime.user_intent.accepted':
            tx = ' '.join(b.get('text', '') for b in p.get('refill_blocks') or [] if isinstance(b, dict))
            if tx.strip():
                prompts.append(tx)
        elif pt == 'runtime.session':
            kind, e = p.get('kind'), p.get('event') or {}
            if kind == 'agent_tree_initialized':
                root = (p.get('record') or {}).get('root_session_id') == sid
            elif kind == 'run':
                ek = e.get('kind')
                if ek == 'assistant_message_committed' and e.get('text'):
                    last_a = e['text']
                elif ek == 'started' and e.get('prompt') and not prompts:
                    prompts.append(e['prompt'])
                elif ek == 'terminal':
                    term, reason = e.get('terminal'), e.get('reason')
        elif pt == 'session.end':
            exit_reason = (p.get('record') or {}).get('exit_reason')
    # Real times: recorded_at is a logical clock (+1 us per record), so use the file's birth and mtime.
    st = os.stat(path)
    start = datetime.fromtimestamp(st.st_birthtime, timezone.utc)
    end = datetime.fromtimestamp(st.st_mtime, timezone.utc)
    if not prompts:
        return None
    err = reason if term == 'failed' else None
    aborted = term in ('cancelled', 'interrupted')
    return rec('muse', sid, cwd, start, end, prompts, last_a, end_reason(last_a, err, aborted),
               f'cd {cwd} && muse resume {sid}', {'root': root, 'model': model, 'terminal': term,
                                                   'terminal_reason': reason, 'exit_reason': exit_reason})


# ------------------------------------------------------------------ jcode

def scan_jcode(path):
    try:
        d = read_json(path)
    except Exception:
        return None
    meta = d.get('meta') or {}
    msgs = d.get('messages') or []

    def text(m):
        c = m.get('content')
        if isinstance(c, list):
            return ' '.join((x.get('text') or x.get('Text') or '') for x in c if isinstance(x, dict))
        return c if isinstance(c, str) else ''

    prompts = [t for m in msgs if m.get('role') == 'user' for t in [text(m)] if t.strip() and not NOISE_RE.match(t)]
    if not prompts:
        return None
    last_a = next((text(m) for m in reversed(msgs) if m.get('role') == 'assistant' and text(m).strip()), '')
    cwd = d.get('working_dir') or meta.get('working_dir') or d.get('cwd')
    st = os.stat(path)
    start = ts_of(d.get('created_at') or meta.get('created_at')) or datetime.fromtimestamp(st.st_birthtime, timezone.utc)
    end = ts_of(d.get('updated_at') or meta.get('updated_at')) or datetime.fromtimestamp(st.st_mtime, timezone.utc)
    sid = os.path.basename(path)[:-len('.json')]
    return rec('jcode', sid, cwd, start, end, prompts, last_a, end_reason(last_a, None, False),
               f'jcode replay {sid}', {'title': d.get('title') or meta.get('title'),
                                       'model': d.get('model') or meta.get('model')})


# ------------------------------------------------------------------ discovery

SCANNERS = {'claude': scan_cc, 'codex': scan_codex, 'muse': scan_muse, 'jcode': scan_jcode}


def session_glob(kind, sid='*'):
    base = path_of(cfg()['session_dirs'][kind])
    return {
        'claude': f'{base}/*/{sid}.jsonl',
        'codex': f'{base}/*/*/*/*{sid}.jsonl',
        'muse': f'{base}/*/*/*/{sid}/session.jsonl',
        'jcode': f'{base}/session_*.json' if sid == '*' else f'{base}/{sid}.json',
    }[kind]


def candidates(since):
    """(kind, path) of every session file touched since `since`."""
    t = since.timestamp()
    for kind in SCANNERS:
        for p in glob.glob(session_glob(kind)):
            try:
                if os.path.getmtime(p) >= t:
                    yield (kind, p)
            except OSError:
                pass


def scan_one(a):
    kind, p = a
    try:
        return SCANNERS[kind](p)
    except Exception as e:
        return {'harness': kind, 'id': p, 'scan_error': repr(e)[:200]}


def find_session(sid):
    """(kind, path) of the session with this id, or None."""
    for kind in SCANNERS:
        hit = glob.glob(session_glob(kind, sid))
        if hit:
            return kind, hit[0]
    return None


# ------------------------------------------------------------------ skeleton and handoff

def skeleton(sid, width=400):
    """A session's skeleton: requests and answers in order, without tool output.
    About 1/50 of the transcript: what to hand to whoever must judge whether a task is closed."""
    found = find_session(sid)
    if not found:
        print(f'session {sid} not found')
        return 1
    kind, p = found
    out = []
    if kind == 'claude':
        for line in read_lines(p):
            try:
                o = json.loads(line)
            except Exception:
                continue
            if o.get('type') not in ('user', 'assistant') or o.get('isMeta'):
                continue
            tx = cc_text((o.get('message') or {}).get('content'))
            if tx and not NOISE_RE.match(tx):
                out.append((o['type'][0].upper(), o.get('timestamp', '')[:16], tx))
    elif kind == 'codex':
        for line in read_lines(p):
            try:
                o = json.loads(line)
            except Exception:
                continue
            pl = o.get('payload') or {}
            if o.get('type') != 'event_msg':
                continue
            it = pl.get('item') or {}
            tx = join_text(it.get('content'))
            when = o.get('timestamp', '')[:16]
            if pl.get('type') == 'user_message':
                out.append(('U', when, pl.get('message', '')))
            elif pl.get('type') == 'agent_message':
                out.append(('A', when, pl.get('message', '')))
            elif it.get('type') == 'UserMessage':
                out.append(('U', when, tx))
            elif it.get('type') == 'AgentMessage':
                out.append(('A', when, tx))
            elif pl.get('type') in ('error', 'turn_aborted'):
                out.append(('!', when, pl.get('message') or pl.get('type')))
    elif kind == 'muse':
        for line in read_lines(p):
            if '"payload_type"' not in line:
                continue
            try:
                o = json.loads(line)
            except Exception:
                continue
            pt, pl = o.get('payload_type'), o.get('payload') or {}
            if pt == 'runtime.user_intent.accepted':
                out.append(('U', '', ' '.join(b.get('text', '') for b in pl.get('refill_blocks') or [] if isinstance(b, dict))))
            elif pt == 'runtime.session' and pl.get('kind') == 'run':
                e = pl.get('event') or {}
                if e.get('kind') == 'assistant_message_committed':
                    out.append(('A', '', e.get('text', '')))
                elif e.get('kind') == 'terminal':
                    out.append(('!', '', f"run {e.get('terminal')}: {e.get('reason')}"))
                elif e.get('kind') == 'todo_snapshot_updated':
                    out.append(('T', '', '; '.join(f"[{i.get('status')}] {i.get('text')}" for i in e.get('items') or [])))
    else:
        d = read_json(p)
        for m in d.get('messages') or []:
            tx = join_text(m.get('content'))
            if tx.strip() and m.get('role') in ('user', 'assistant'):
                out.append((m['role'][0].upper(), '', tx))
    # Consecutive repeats (streaming, updated todo lists) add nothing.
    prev = None
    print(f'# {p}')
    for k, t, tx in out:
        key = (k, tx[:200])
        if key == prev:
            continue
        prev = key
        print(f'{k} {t} {clip(tx, width)}')
    return 0


def handoff(sid):
    """Compact context (under ~2k tokens) to continue on another harness what a session was doing."""
    found = find_session(sid)
    if not found:
        print(f'session {sid} not found')
        return 1
    r = scan_one(found)
    if not r or r.get('scan_error'):
        print(f'session {sid} could not be read')
        return 1
    print(f"# Handoff of {r['harness']} {sid}\nDirectory: {r.get('cwd')}\nEnded: {r.get('end')} ({r.get('end_reason')})\n")
    print('## First request\n' + clip(r['first_prompt'], 1200))
    print('\n## Last request\n' + clip(r['last_prompt'], 800))
    print('\n## Last answer\n' + clip(r['last_assistant'], 800))
    cwd = r.get('cwd')
    if cwd and os.path.isdir(cwd):
        import subprocess

        def git(*a):
            return subprocess.run(['git', '-C', cwd, *a], capture_output=True, text=True).stdout.strip()

        if git('rev-parse', '--is-inside-work-tree') == 'true':
            print('\n## Git now\n' + git('status', '--short', '--branch')[:1500] + '\n' + git('log', '--oneline', '-8'))
    print("\nBefore continuing: check in the code what is really done, the last answer is not proof.")
    return 0


# ------------------------------------------------------------------ resume cards on a Topics board

def inbox_dir():
    return path_of(cfg()['inbox_dir']).rstrip('/')


def topics(method, path, body=None):
    """Call to the local Topics REST API (localhost only, no token)."""
    import ssl
    import urllib.request
    t = cfg()['topics']
    ctx = None
    if t.get('ca_file') and os.path.exists(path_of(t['ca_file'])):
        ctx = ssl.create_default_context(cafile=path_of(t['ca_file']))
        # Python 3.13+ rejects a CA without keyUsage: stay pinned to it, minus the strict check.
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(t['url'].rstrip('/') + path, data=data, method=method,
                                 headers={'content-type': 'application/json'} if data else {})
    with urllib.request.urlopen(req, context=ctx, timeout=15) as r:
        return json.loads(r.read() or b'{}')


def project_id(path):
    """Port of projectIdForPath (shared/board-base.ts): folder name + 6-digit base36 hash."""
    path = path.rstrip('/')
    h = 0
    for ch in path:
        h = ((h << 5) - h) + ord(ch)
        h = ((h + 2**31) % 2**32) - 2**31  # same as `hash |= 0` in JS
    n, s = abs(h), ''
    while n:
        s = '0123456789abcdefghijklmnopqrstuvwxyz'[n % 36] + s
        n //= 36
    return (path.split('/')[-1] or 'project') + '-' + (s or '0')[:6]


def all_boards():
    """Topics' board index does not list a project registered a moment ago, so the inbox
    is added by hand with the id the server would give it."""
    boards = topics('GET', '/api/all-boards/projects').get('projects', [])
    inbox = inbox_dir()
    if os.path.isdir(inbox) and not any(b['path'].rstrip('/') == inbox for b in boards):
        boards.append({'projectId': project_id(inbox), 'name': 'inbox', 'path': inbox})
    return boards


def board_for(row, boards):
    """Board of the repo the session worked on: longest prefix of its cwd, else the board
    most cited in the session's paths, else the inbox."""
    def match(p):
        best = None
        for b in boards:
            bp = b['path'].rstrip('/')
            if bp != HOME and under(p, bp) and (not best or len(bp) > len(best['path'].rstrip('/'))):
                best = b
        return best

    hit = match(row.get('cwd') or '')
    if hit:
        return hit
    found = find_session(row['id'])
    if found:
        c = Counter()
        with open(found[1], errors='ignore') as f:
            for line in f:
                for p in PATH_RE.findall(line):
                    b = match(p)
                    if b:
                        c[b['projectId']] += 1
        if c:
            top = c.most_common(1)[0][0]
            return next(b for b in boards if b['projectId'] == top)
    return next((b for b in boards if b['path'].rstrip('/') == inbox_dir()), None)


def is_candidate(r):
    """Work sessions dead on a quota limit or API error. 'interrupted' (Ctrl-C, steering)
    stays out: it is almost always the writer's choice, not a lost task."""
    if r.get('scan_error') or r.get('end_reason') not in ('limit', 'error'):
        return False
    if r.get('klass') == 'agent' or '/scratchpad' in (r.get('cwd') or ''):
        return False
    return bool(r.get('first_prompt'))


def card_text(r):
    title = 'Resume: ' + clip(r['first_prompt'], 70)
    end = (r.get('end') or '')[:16].replace('T', ' ')
    me = os.path.realpath(__file__)
    desc = (f"{r['harness']} session {r['id']} ended on {end} UTC with {r['end_reason']}: \"{clip(r['last_assistant'], 160)}\".\n"
            f"Directory: {r.get('cwd')}\nLast request: {clip(r['last_prompt'], 300)}\n\n"
            f"Resume: `{r['resume']}`\nCompact context for another harness: "
            f"`python3 {me} handoff {r['id']}`\n\n"
            "How to verify: the bar of the original task passes (commit, PR, tests); if it was already "
            "closed, move this card to done with the proof in a comment.")
    return title, desc


def load_state():
    try:
        return read_json(os.path.join(path_of(cfg()['state_dir']), 'carded.json'))
    except Exception:
        return {}


def save_state(state):
    d = path_of(cfg()['state_dir'])
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, 'carded.json.tmp')
    with open(tmp, 'w') as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, os.path.join(d, 'carded.json'))


def dead_sessions(days):
    frm = datetime.now().astimezone() - timedelta(days=days)
    rows = [r for r in (scan_one(a) for a in candidates(frm)) if r]
    return [r for r in rows if is_candidate(r) and ts_of(r.get('end')) and ts_of(r['end']) >= frm]


def now_iso():
    return datetime.now().astimezone().isoformat()


def sweep(days, dry):
    cands = dead_sessions(days)
    state = load_state()
    boards = all_boards()
    made = 0
    for r in cands:
        key = f"{r['harness']}:{r['id']}"
        if key in state:
            continue
        b = board_for(r, boards)
        title, desc = card_text(r)
        if not b:
            print(f'NO BOARD for {key} ({r.get("cwd")}): create the inbox board at {inbox_dir()}')
            continue
        if dry:
            print(f'[dry] {b["projectId"]}: {title}')
            continue
        # Explicit status: without one Topics puts the card in todo and auto-dispatch starts an agent.
        t = topics('POST', f"/api/boards/{b['projectId']}/tasks",
                   {'text': title, 'description': desc, 'priority': 3, 'status': 'backlog',
                    'createdBy': 'session-ledger', 'fingerprint': key})
        state[key] = {'card': t.get('id'), 'board': b['projectId'], 'at': now_iso()}
        made += 1
        print(f'card {str(t.get("id"))[:8]} on {b["projectId"]}: {title}')
    un = cfg()['unanswered']
    if un['enabled'] and un['db_path'] and os.path.exists(path_of(un['db_path'])):
        made += sweep_unanswered(days, dry, boards, state)
    if not dry:
        save_state(state)
    print(f'{len(cands)} sessions dead on limit/error in the last {days:g} days, {made} new cards')
    return 0


def sweep_unanswered(days, dry, boards, state):
    """Cards (and a macOS notification) for owner messages left without a reply."""
    un = cfg()['unanswered']
    wanted = un['board_path'] and path_of(un['board_path']).rstrip('/')
    board = (next((b for b in boards if b['path'].rstrip('/') == wanted), None) if wanted else None) \
        or next((b for b in boards if b['path'].rstrip('/') == inbox_dir()), None)
    made = 0
    for u in unanswered(hours=days * 24):
        key = f"unanswered:{u['session']}:{u['seq']}"
        if key in state:
            continue
        when = datetime.fromtimestamp(u['at'] / 1000).astimezone().strftime('%Y-%m-%d %H:%M')
        title = 'Unanswered: ' + clip(u['text'], 70)
        desc = (f"{u['count']} message(s) left without a reply since {when} (chat session {u['session']}). "
                f"First: \"{clip(u['text'], 300)}\". Last: \"{clip(u['last'], 300)}\".\n\n"
                "How to verify: the reply (or the work) was delivered, and this card moves to done with the proof.")
        if dry or not board:
            print(f'[{"dry" if dry else "no board"}] {title}')
            continue
        # Notify first: it is the part that matters, and it must arrive even if Topics is down.
        if un['notify']:
            notify_mac('Message left unanswered', f"{when}: {clip(u['text'], 120)}")
        t = topics('POST', f"/api/boards/{board['projectId']}/tasks",
                   {'text': title, 'description': desc, 'priority': 4, 'status': 'backlog',
                    'source': f'message:{key}', 'fingerprint': key})
        state[key] = {'card': t.get('id'), 'board': board['projectId'], 'at': now_iso()}
        made += 1
        print(f'card {str(t.get("id"))[:8]} on {board["projectId"]}: {title}')
    return made


def check(days):
    """The bar: exits 1 if a session dead on limit/error has no live card on its board."""
    cands = dead_sessions(days)
    state = load_state()
    # Board by board: the global list skips boards the Topics index does not know yet.
    alive = set()
    for b in {s['board'] for s in state.values()}:
        alive |= {t.get('id') for t in topics('GET', f'/api/boards/{b}/tasks').get('tasks', [])}
    bad = []
    for r in cands:
        s = state.get(f"{r['harness']}:{r['id']}")
        if not s:
            bad.append(f"no card: {r['harness']}:{r['id']} {clip(r['first_prompt'], 60)}")
        elif s['card'] not in alive:
            bad.append(f"card gone: {s['card']} ({r['harness']}:{r['id']})")
    cards = [s['card'] for s in state.values()]
    if len(cards) != len(set(cards)):
        bad.append('duplicate cards in the state')
    for b in bad:
        print(b)
    print(f'{len(cands)} sessions to cover, {len(bad)} problems')
    return 1 if bad else 0


# ------------------------------------------------------------------ unanswered messages

def chat_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ' '.join(x.get('text', '') for x in content if isinstance(x, dict) and x.get('type') == 'text')
    return ''


def notify_mac(title, text):
    import subprocess
    esc = lambda s: s.replace('\\', '\\\\').replace('"', "'")
    script = f'display notification "{esc(text)[:180]}" with title "{esc(title)}"'
    subprocess.run(['osascript', '-e', script], capture_output=True)


def unanswered(hours=24, grace_min=None, db=None, now=None, owner_ids=None, meta_key=None, silent_tokens=None):
    """Owner messages in direct chats with an assistant agent left unanswered for more than grace_min.

    Reads a SQLite database with tables session_windows(session_id, chat_type) and
    transcript_events(session_id, seq, event_json, created_at in ms). A reply is an assistant
    text that is not a silent token; deliveries through a message tool always carry text, so a
    cron writing into the chat closes the wait (accepted limit). A message only counts as the
    owner's when it carries a sender id: test traffic enters as owner but without one.
    now (ms) replays history: --at on the CLI. Every option defaults to the config."""
    import sqlite3
    import time
    from contextlib import closing
    un = cfg()['unanswered']
    grace_min = un['grace_minutes'] if grace_min is None else grace_min
    owner_ids = set(un['owner_sender_ids'] if owner_ids is None else owner_ids)
    meta_key = meta_key or un['meta_key']
    silent = re.compile(r'^\s*(' + '|'.join(re.escape(t) for t in (silent_tokens or un['silent_tokens'])) + r')\s*$')
    db = db or (un['db_path'] and path_of(un['db_path']))
    if not db:
        raise ValueError('unanswered.db_path is not configured')
    with closing(sqlite3.connect(f'file:{db}?mode=ro', uri=True, timeout=10)) as con:
        now = now or time.time() * 1000
        since = now - hours * 3600 * 1000
        direct = {r[0] for r in con.execute("select session_id from session_windows where chat_type = 'direct'")}
        pending, out = {}, []
        for sid, seq, at, ej in con.execute(
                'select session_id, seq, created_at, event_json from transcript_events '
                'where created_at > ? and created_at <= ? order by session_id, seq', (since, now)):
            if sid not in direct:
                continue
            try:
                m = json.loads(ej).get('message') or {}
            except Exception:
                continue
            meta = m.get(meta_key) or {}
            sender = meta.get('senderId')
            if m.get('role') == 'user' and meta.get('senderIsOwner') and sender and (not owner_ids or sender in owner_ids):
                pending.setdefault(sid, []).append((seq, at, chat_text(m.get('content'))))
            elif m.get('role') == 'assistant':
                t = chat_text(m.get('content'))
                if t.strip() and not silent.match(t) and not m.get('errorMessage'):
                    pending.pop(sid, None)
    for sid, msgs in pending.items():
        old = [x for x in msgs if now - x[1] > grace_min * 60 * 1000]
        if old:
            out.append({'session': sid, 'seq': old[0][0], 'at': old[0][1], 'count': len(old),
                        'text': old[0][2], 'last': old[-1][2]})
    return out


# ------------------------------------------------------------------ main

def cmd_scan(a):
    frm = datetime.fromisoformat(a.frm).astimezone()
    to = datetime.fromisoformat(a.to).astimezone() if a.to else datetime.now().astimezone()
    files = list(candidates(frm))
    with Pool(min(8, os.cpu_count() or 1)) as pool:
        rows = [r for r in pool.imap_unordered(scan_one, files, chunksize=4) if r]
    keep = []
    for r in rows:
        if r.get('scan_error'):
            keep.append(r)
            continue
        e = ts_of(r.get('end'))
        if e and frm <= e <= to:
            keep.append(r)
    keep.sort(key=lambda r: r.get('end') or '')
    with open(a.out, 'w') as f:
        for r in keep:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')
    c = Counter((r.get('harness'), r.get('klass'), r.get('end_reason')) for r in keep)
    print(f'{len(files)} files, {len(keep)} sessions in the window -> {a.out}')
    for k, n in sorted(c.items(), key=lambda x: -x[1]):
        print(f'  {n:5d}  {k}')
    return 0


def cmd_unanswered(a):
    if not cfg()['unanswered']['db_path']:
        print('unanswered.db_path is not set in ' + str(config_path()))
        return 2
    at = datetime.fromisoformat(a.at).astimezone().timestamp() * 1000 if a.at else None
    out = unanswered(hours=a.hours, now=at)
    for u in out:
        when = datetime.fromtimestamp(u['at'] / 1000).astimezone().strftime('%Y-%m-%d %H:%M')
        print(when, f"x{u['count']}", u['session'], clip(u['text'], 100))
    return 1 if out else 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog='ledger.py', description=__doc__.split('\n')[0])
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('scan', help='one JSON row per session in a time window')
    p.add_argument('--from', dest='frm', required=True)
    p.add_argument('--to')
    p.add_argument('--out', required=True)
    p = sub.add_parser('skeleton', help="a session's requests and answers, without tool output")
    p.add_argument('id')
    p.add_argument('--width', type=int, default=400)
    p = sub.add_parser('handoff', help='compact context to continue a session on another harness')
    p.add_argument('id')
    for name, hint in (('sweep', 'create a resume card for each session dead on limit/error'),
                       ('check', 'exit 1 if such a session has no live card')):
        p = sub.add_parser(name, help=hint)
        p.add_argument('--days', type=float, default=3)
        if name == 'sweep':
            p.add_argument('--dry-run', action='store_true')
    p = sub.add_parser('unanswered', help='owner chat messages left without a reply (exit 1 if any)')
    p.add_argument('--hours', type=float, default=24)
    p.add_argument('--at', help="replay history: 'YYYY-MM-DD HH:MM', local time")
    a = ap.parse_args(argv)
    return {
        'scan': lambda: cmd_scan(a),
        'skeleton': lambda: skeleton(a.id, a.width),
        'handoff': lambda: handoff(a.id),
        'sweep': lambda: sweep(a.days, a.dry_run),
        'check': lambda: check(a.days),
        'unanswered': lambda: cmd_unanswered(a),
    }[a.cmd]()


if __name__ == '__main__':
    sys.exit(main())
