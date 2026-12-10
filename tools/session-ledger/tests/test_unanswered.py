"""Unit tests for session-ledger. Run: python3 -m pytest tests -q (or python3 -m unittest discover tests).

Every fixture is synthetic and lives in a temporary directory; the real home is never read.
"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import ledger  # noqa: E402

NOW = 1_800_000_000_000
MIN = 60 * 1000
META_KEY = '__meta'
OWNER = {'senderIsOwner': True, 'senderId': 'user-1', 'transport': {'channel': 'chat'}}


def user(text, meta=OWNER):
    return {'type': 'message', 'message': {'role': 'user', 'content': text, META_KEY: meta}}


def bot(text, **extra):
    return {'type': 'message', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': text}], **extra}}


# session -> (chat_type, [(minutes ago, event)]); the name states the expected outcome
CASES = {
    'silent-no-reply': ('direct', [(60, user('are you there?')), (59, bot('NO_REPLY'))]),
    'silent-nothing': ('direct', [(90, user('Look harder'))]),
    'answered': ('direct', [(60, user('how is it going')), (59, bot('Fine, tell me.'))]),
    'answered-via-tool': ('direct', [(60, user('search')), (59, bot('Here it is', model='delivery-mirror')),
                                     (59, bot('NO_REPLY'))]),
    'test-traffic': ('direct', [(60, user('Reply with exactly: PING-OK', {'senderIsOwner': True}))]),
    'other-sender': ('direct', [(60, user('hello', {'senderIsOwner': True, 'senderId': 'user-2'}))]),
    'group': ('group', [(60, user('see you at 5'))]),
    'still-in-time': ('direct', [(5, user('done?'))]),
    'answered-then-silent': ('direct', [(120, user('a')), (119, bot('ok')), (40, user('and then?')), (39, bot('HEARTBEAT_OK'))]),
    'silent-after-tool': ('direct', [(60, user('are you there?')), (59, {'type': 'message', 'message': {
        'role': 'assistant', 'content': [{'type': 'toolCall', 'name': 'exec'}]}}), (58, bot('NO_REPLY'))]),
}
EXPECTED = {'silent-no-reply', 'silent-nothing', 'answered-then-silent', 'silent-after-tool', 'other-sender'}


def build_db(path):
    con = sqlite3.connect(path)
    con.execute('create table session_windows (session_id text, chat_type text)')
    con.execute('create table transcript_events (session_id text, seq int, event_json text, created_at int)')
    for sid, (chat, events) in CASES.items():
        con.execute('insert into session_windows values (?, ?)', (sid, chat))
        for seq, (ago, e) in enumerate(events):
            con.execute('insert into transcript_events values (?, ?, ?, ?)', (sid, seq, json.dumps(e), NOW - ago * MIN))
    con.commit()
    con.close()


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(''.join(json.dumps(r) + '\n' for r in rows))


class LedgerTestCase(unittest.TestCase):
    """Points the tool at a temporary config so no test can read or write the real home."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self._old_env = os.environ.get('SESSION_LEDGER_CONFIG')
        self.config_file = self.tmp / 'config.json'
        os.environ['SESSION_LEDGER_CONFIG'] = str(self.config_file)
        self.set_config({})

    def tearDown(self):
        if self._old_env is None:
            os.environ.pop('SESSION_LEDGER_CONFIG', None)
        else:
            os.environ['SESSION_LEDGER_CONFIG'] = self._old_env
        ledger.reload_config()
        self._tmp.cleanup()

    def set_config(self, extra):
        base = {
            'state_dir': str(self.tmp / 'state'),
            'inbox_dir': str(self.tmp / 'inbox'),
            'session_dirs': {k: str(self.tmp / 'sessions' / k) for k in ('claude', 'codex', 'muse', 'jcode')},
        }
        base.update(extra)
        self.config_file.write_text(json.dumps(base))
        ledger.reload_config()


class UnansweredTest(LedgerTestCase):
    def test_detector_replays_history(self):
        db = str(self.tmp / 'chat.sqlite')
        build_db(db)
        opts = dict(hours=24, grace_min=20, db=db, meta_key=META_KEY)
        got = {u['session'] for u in ledger.unanswered(now=NOW, **opts)}
        later = {u['session'] for u in ledger.unanswered(now=NOW + 30 * MIN, **opts)}
        # other-sender is only excluded when the owner ids are restricted (see next test)
        self.assertEqual(got, EXPECTED)
        self.assertEqual(later, EXPECTED | {'still-in-time'})

    def test_owner_ids_restrict_senders(self):
        db = str(self.tmp / 'chat.sqlite')
        build_db(db)
        got = {u['session'] for u in ledger.unanswered(hours=24, grace_min=20, db=db, now=NOW,
                                                       meta_key=META_KEY, owner_ids=['user-1'])}
        self.assertEqual(got, EXPECTED - {'other-sender'})

    def test_config_drives_the_defaults(self):
        db = str(self.tmp / 'chat.sqlite')
        build_db(db)
        self.set_config({'unanswered': {'enabled': True, 'db_path': db, 'meta_key': META_KEY,
                                        'owner_sender_ids': ['user-1'], 'grace_minutes': 20}})
        got = {u['session'] for u in ledger.unanswered(hours=24, now=NOW)}
        self.assertEqual(got, EXPECTED - {'other-sender'})

    def test_unconfigured_db_is_an_error_not_a_crash_on_cli(self):
        self.assertEqual(ledger.main(['unanswered']), 2)


class ConfigTest(LedgerTestCase):
    def test_missing_config_gives_neutral_defaults(self):
        os.environ['SESSION_LEDGER_CONFIG'] = str(self.tmp / 'does-not-exist.json')
        c = ledger.reload_config()
        self.assertFalse(c['unanswered']['enabled'])
        self.assertEqual(c['agent_dirs'], [])
        self.assertEqual(c['topics']['url'], 'https://localhost:3333')
        self.assertTrue(ledger.path_of(c['state_dir']).startswith(str(Path.home())))

    def test_broken_config_falls_back_to_defaults(self):
        self.config_file.write_text('{not json')
        self.assertEqual(ledger.reload_config()['topics']['url'], 'https://localhost:3333')

    def test_partial_override_keeps_sibling_defaults(self):
        self.set_config({'topics': {'url': 'http://127.0.0.1:4000'}})
        t = ledger.cfg()['topics']
        self.assertEqual((t['url'], t['ca_file']), ('http://127.0.0.1:4000', None))


class ClassifyTest(LedgerTestCase):
    def test_end_reason(self):
        self.assertEqual(ledger.end_reason("You've hit your weekly limit", None, False), 'limit')
        self.assertEqual(ledger.end_reason('', 'HTTP 429 from the API', False), 'limit')
        self.assertEqual(ledger.end_reason('', 'overloaded', False), 'error')
        self.assertEqual(ledger.end_reason('done', None, True), 'interrupted')
        self.assertEqual(ledger.end_reason('done', None, False), 'ok')

    def test_klass_uses_configured_agent_dirs(self):
        self.set_config({'agent_dirs': [str(self.tmp / 'assistant')]})
        self.assertEqual(ledger.klass(str(self.tmp / 'assistant' / 'sub')), 'agent')
        self.assertEqual(ledger.klass(str(self.tmp / 'repo')), 'work')
        self.assertEqual(ledger.klass('/tmp/x'), 'tmp')

    def test_project_id_matches_the_typescript_original(self):
        # values produced by projectIdForPath in shared/board-base.ts
        self.assertEqual(ledger.project_id('/tmp/demo-project'), 'demo-project-8qnyom')
        self.assertEqual(ledger.project_id('/home/user-1/.topics/session-ledger/inbox/'), 'inbox-a7rubx')


class ScanTest(LedgerTestCase):
    def claude_session(self, sid, turns):
        write_jsonl(self.tmp / 'sessions' / 'claude' / 'repo-a' / f'{sid}.jsonl', turns)

    @staticmethod
    def turn(kind, text, ts, **extra):
        return {'type': kind, 'timestamp': ts, 'cwd': '/work/repo-a', 'message': {'content': text}, **extra}

    def test_scan_claude_limit(self):
        self.claude_session('s-limit', [
            self.turn('user', 'build the report', '2026-10-01T10:00:00Z'),
            self.turn('assistant', "You've hit your weekly limit", '2026-10-01T10:05:00Z', isApiErrorMessage=True),
        ])
        r = ledger.scan_cc(str(self.tmp / 'sessions' / 'claude' / 'repo-a' / 's-limit.jsonl'))
        self.assertEqual((r['harness'], r['id'], r['end_reason']), ('claude', 's-limit', 'limit'))
        self.assertEqual(r['resume'], 'cd /work/repo-a && claude --resume s-limit')
        self.assertTrue(ledger.is_candidate(r))

    def test_error_recovered_by_an_answer_is_ok(self):
        self.claude_session('s-ok', [
            self.turn('user', 'go', '2026-10-01T10:00:00Z'),
            self.turn('assistant', 'overloaded', '2026-10-01T10:01:00Z', isApiErrorMessage=True),
            self.turn('assistant', 'Done.', '2026-10-01T10:02:00Z'),
        ])
        r = ledger.scan_cc(str(self.tmp / 'sessions' / 'claude' / 'repo-a' / 's-ok.jsonl'))
        self.assertEqual(r['end_reason'], 'ok')
        self.assertFalse(ledger.is_candidate(r))

    def test_free_text_about_limits_does_not_count(self):
        self.claude_session('s-text', [
            self.turn('user', 'go', '2026-10-01T10:00:00Z'),
            self.turn('assistant', 'Blocked by a rate limit, will retry', '2026-10-01T10:01:00Z'),
        ])
        r = ledger.scan_cc(str(self.tmp / 'sessions' / 'claude' / 'repo-a' / 's-text.jsonl'))
        self.assertEqual(r['end_reason'], 'ok')

    def test_find_session_and_skeleton(self):
        self.claude_session('s-find', [
            self.turn('user', 'first request', '2026-10-01T10:00:00Z'),
            self.turn('assistant', 'first answer', '2026-10-01T10:01:00Z'),
        ])
        kind, path = ledger.find_session('s-find')
        self.assertEqual(kind, 'claude')
        self.assertTrue(path.endswith('s-find.jsonl'))
        self.assertIsNone(ledger.find_session('nope'))
        self.assertEqual(ledger.skeleton('s-find'), 0)
        self.assertEqual(ledger.skeleton('nope'), 1)

    def test_scan_codex_limit(self):
        p = self.tmp / 'sessions' / 'codex' / '2026' / '10' / '01' / 'rollout-c-1.jsonl'
        write_jsonl(p, [
            {'timestamp': '2026-10-01T10:00:00Z', 'type': 'session_meta', 'payload': {'id': 'c-1', 'cwd': '/work/repo-b'}},
            {'timestamp': '2026-10-01T10:00:01Z', 'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'fix it'}},
            {'timestamp': '2026-10-01T10:00:02Z', 'type': 'event_msg',
             'payload': {'type': 'error', 'message': "You've hit your usage limit"}},
        ])
        self.assertEqual(ledger.find_session('c-1')[0], 'codex')
        r = ledger.scan_codex(str(p))
        self.assertEqual((r['id'], r['end_reason'], r['cwd']), ('c-1', 'limit', '/work/repo-b'))


class SweepTest(LedgerTestCase):
    def test_sweep_creates_one_card_and_remembers_it(self):
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc).isoformat()
        write_jsonl(self.tmp / 'sessions' / 'claude' / 'repo-a' / 's-dead.jsonl', [
            {'type': 'user', 'timestamp': now, 'cwd': str(self.tmp / 'repo-a'), 'message': {'content': 'ship the feature'}},
            {'type': 'assistant', 'timestamp': now, 'message': {'content': "You've hit your weekly limit"},
             'isApiErrorMessage': True},
        ])
        board = {'projectId': 'repo-a-abc123', 'name': 'repo-a', 'path': str(self.tmp / 'repo-a')}
        calls = []

        def fake_topics(method, path, body=None):
            calls.append((method, path, body))
            if path == '/api/all-boards/projects':
                return {'projects': [board]}
            return {'id': 'card-1'}

        real = ledger.topics
        ledger.topics = fake_topics
        try:
            self.assertEqual(ledger.sweep(1, False), 0)
            self.assertEqual(ledger.sweep(1, False), 0)  # second run: already carded
        finally:
            ledger.topics = real
        posts = [c for c in calls if c[0] == 'POST']
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0][1], '/api/boards/repo-a-abc123/tasks')
        self.assertEqual(posts[0][2]['status'], 'backlog')
        self.assertTrue(posts[0][2]['text'].startswith('Resume: ship the feature'))
        self.assertIn('claude:s-dead', ledger.load_state())


if __name__ == '__main__':
    unittest.main()
