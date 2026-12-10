import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import registry


class AgentBriefTest(unittest.TestCase):
    def test_person_text_is_not_a_brief(self):
        # Cases from the adversarial check of 28/10: a person may close with these words.
        self.assertFalse(registry.looks_like_agent_brief("Dimmi se va bene, rispondi in italiano"))
        self.assertFalse(registry.looks_like_agent_brief("# Note\n" + "x" * 1500))
        self.assertFalse(registry.looks_like_agent_brief("guarda questo " + "y" * 400 + " [Subagent Context]"))

    def test_harness_markers_are_briefs(self):
        self.assertTrue(registry.looks_like_agent_brief("[Subagent Context] task"))
        self.assertTrue(registry.looks_like_agent_brief("Background (from the session that started this one):\nctx"))
        self.assertTrue(registry.looks_like_agent_brief("# Fix login\n\nRepo ~/Projects/app"))


if __name__ == "__main__":
    unittest.main()
