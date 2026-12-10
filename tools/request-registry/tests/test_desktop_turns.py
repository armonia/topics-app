import datetime as dt
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import registry

REMINDER = "<system-reminder>\nnote from the app\n</system-reminder>"


class DesktopTurnsTest(unittest.TestCase):
    """Turns as the desktop app writes them (30/10): the person's text behind a reminder block, plus a scheduled
    notification that carries no prefix the old filter knew."""

    def collect(self, rows):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "-Users-x-Projects-zeno"
            project.mkdir()
            (project / "s1.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            saved = registry.PROJECTS
            registry.PROJECTS = Path(tmp)
            try:
                now = dt.datetime.now(dt.timezone.utc)
                found = registry.collect_claude(now - dt.timedelta(days=1), now + dt.timedelta(days=1), registry.new_stats())
            finally:
                registry.PROJECTS = saved
        return {message["msg_id"]: message for message in found}

    def row(self, uuid, content, **fields):
        stamp = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1)).isoformat().replace("+00:00", "Z")
        return dict({"type": "user", "uuid": uuid, "timestamp": stamp, "entrypoint": "claude-desktop",
                     "message": {"role": "user", "content": content}}, **fields)

    def test_text_behind_a_reminder_is_kept_without_the_reminder(self):
        got = self.collect([self.row("u1", [{"type": "text", "text": REMINDER},
                                            {"type": "text", "text": "rifai la landing di Acme entro venerdi"}],
                                     promptSource="sdk", turnOrigin="human", origin={"kind": "human"})])
        self.assertIn("u1", got)
        self.assertEqual(got["u1"]["origin"], "person")
        self.assertIn("landing di Acme", got["u1"]["text"])
        self.assertNotIn("system-reminder", got["u1"]["text"])

    def test_agent_turn_behind_a_reminder_stays_out(self):
        got = self.collect([self.row("u5", [{"type": "text", "text": REMINDER},
                                            {"type": "text", "text": "<cross-session-message from=\"x\"> fatto"}],
                                     turnOrigin="sdk", origin={"kind": "sdk"})])
        self.assertNotIn("u5", got)

    def test_reminder_alone_is_not_a_message(self):
        self.assertEqual(self.collect([self.row("u3", REMINDER, origin={"kind": "human"})]), {})

    def test_scheduled_turn_is_an_agent(self):
        got = self.collect([self.row("u2", "Giro notturno: controlla le card ferme",
                                     turnOrigin="scheduled", origin={"kind": "task-notification"})])
        self.assertFalse("u2" in got and got["u2"]["origin"] == "person")

    def test_old_transcript_without_origin_keeps_the_prefix_rule(self):
        got = self.collect([self.row("u4", "metti il logo nuovo nel footer")])
        self.assertEqual(got["u4"]["origin"], "person")

    def test_interrupted_marker_is_prefiltered(self):
        self.assertTrue(registry.prefilter_reason("[Request interrupted by user]"))


if __name__ == "__main__":
    unittest.main()
