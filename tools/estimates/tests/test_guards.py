"""An automatic guard (a turn-end hook) is not the owner: counted apart, never waited for.

The two cases are cards 96dbc56d (ui-design guard) and 55665acf (guard on «puoi chiuderla»): in both, the only
«message» after the card's envelope was a guard. The rows are rebuilt in the shape the server writes them; the real
texts and times stay on the owner's machine.
"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import stime  # noqa: E402

NOW = stime.ts("2026-10-03T00:00:00Z")
ENVELOPE = [{"kind": "dispatched-envelope"}]
NUDGE = [{"kind": "hook-nudge", "attempt": 1}]


def at(hhmmss):
    return f"2026-10-01T{hhmmss}.000Z"


def card(guard_text, guard_blocks):
    """envelope, 5 minutes of work, the guard 10.6 minutes later, 2 more minutes of work."""
    return [
        ("user", at("10:00:00"), "Work on the card", None, None, json.dumps(ENVELOPE)),
        ("assistant", at("10:00:00"), "⏳ Card: 30 min", "end_turn", 5 * 60_000, None),
        ("user", at("10:15:36"), guard_text, None, None, json.dumps(guard_blocks) if guard_blocks else None),
        ("assistant", at("10:15:36"), "Fatto.", "end_turn", 2 * 60_000, None),
    ]


def measure(rows):
    return stime.lavori_da(stime.eventi_topics(rows, "t"), NOW)


class Guards(unittest.TestCase):
    CASES = {
        "96dbc56d": "ui-design: the client changed, run the ui-design skill before closing.",
        "55665acf": "You wrote «puoi chiuderla»: run your retrospective and apply it.",
    }

    def test_a_guard_is_counted_apart_and_nobody_waits_on_it(self):
        for name, text in self.CASES.items():
            with self.subTest(card=name):
                jobs = measure(card(text, NUDGE))
                self.assertEqual(1, len(jobs))
                self.assertEqual((0, 1, 0, 7, 10.6), tuple(jobs[0][k] for k in
                                 ("messaggi", "guardie", "attesa_min", "vero_min", "fermo_min")))

    def test_the_owners_own_message_is_still_counted_and_waited_for(self):
        for blocks in (None, [{**NUDGE[0], "byPerson": True}]):  # typed, or a nudge the owner sent again by hand
            with self.subTest(blocks=blocks):
                job = measure(card("Rifallo", blocks))[0]
                self.assertEqual((1, 0, 10.6), (job["messaggi"], job["guardie"], job["attesa_min"]))

    def test_stop_hook_feedback_in_a_claude_code_transcript_is_a_guard(self):
        def row(kind, t, text, **extra):
            return {"type": kind, "timestamp": at(t), "sessionId": "s",
                    "message": {"role": kind, "content": text if kind == "user" else [{"type": "text", "text": text}]}, **extra}

        jobs = stime.lavori_da([row("user", "10:00:00", "fai"), row("assistant", "10:00:00", "⏳ Cosa: 30 min"),
                                row("assistant", "10:05:00", "Fatto."),
                                row("user", "10:05:30", "Stop hook feedback:\n[guard]: check it", isMeta=True),
                                row("assistant", "10:07:00", "Controllato.")], NOW)
        self.assertEqual((1, 1, 0), tuple(jobs[0][k] for k in ("messaggi", "guardie", "attesa_min")))

    def test_the_database_read_passes_the_mark(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "topics.db")
            db = sqlite3.connect(path)
            db.execute("CREATE TABLE topics (id TEXT, session_key TEXT)")
            db.execute("CREATE TABLE messages (session_key TEXT, role TEXT, timestamp TEXT, content TEXT, end_reason TEXT, "
                       "latency_ms INTEGER, blocks TEXT, branch_index INTEGER, sort_order INTEGER)")
            db.execute("INSERT INTO topics VALUES ('t', 'k')")
            db.executemany("INSERT INTO messages VALUES ('k', ?, ?, ?, ?, ?, ?, 0, ?)",
                           [(*r, i) for i, r in enumerate(card(self.CASES["96dbc56d"], NUDGE))])
            db.commit()
            db.close()
            before, stime.TOPICS_DB = stime.TOPICS_DB, Path(path)
            try:
                jobs = stime.lavori_topics(stime.ts(at("00:00:00")), NOW)
            finally:
                stime.TOPICS_DB = before
        self.assertEqual([(0, 1, 0)], [(j["messaggi"], j["guardie"], j["attesa_min"]) for j in jobs])


if __name__ == "__main__":
    unittest.main()
