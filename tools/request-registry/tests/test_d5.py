import unittest

import registry


class SecondaryHistoryBlockTests(unittest.TestCase):
    def test_history_is_excluded_but_current_message_after_delivery_is_kept(self):
        fence = chr(96) * 3
        for marker in ("Recent chat history:", "Chat history since last reply"):
            transcript = (
                "Conversation header\n" + fence + "context\n{}\n" + fence + "\n"
                + marker + "\n"
                "Maria: messaggio storico\n"
                "owner: altra richiesta storica\n"
                "Delivery: messaggio corrente\n\n"
                "Volo economico per Lisbona"
            )

            with self.subTest(marker=marker):
                body = registry.secondary_body(transcript)
                self.assertIn("Volo economico per Lisbona", body)
                self.assertNotIn("messaggio storico", body)
                self.assertNotIn("Delivery:", body)


if __name__ == "__main__":
    unittest.main()
