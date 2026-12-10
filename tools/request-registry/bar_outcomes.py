#!/usr/bin/env python3
"""Outcome bar: exits 0 when a request whose card was archived is reported as lost.
`--mutation` removes the check and must exit non-zero. The other `--mutation-*` flags widen one threshold of
linking.py each and must make a negative case fail."""
import datetime as dt
import sys

import linking
import outcomes

NOW = dt.datetime(2030, 3, 26, 12, 0, tzinfo=dt.timezone.utc)
OLD = "2030-03-17T01:00:00Z"
RECENT = "2030-03-26T08:00:00Z"
DONE_PROOF = {"id": "c" * 36, "status": "done", "deliveryCommit": "abc123"}
DONE_BARE = {"id": "d" * 36, "status": "done"}
LIVE_CARD = {"id": "e" * 36, "status": "todo"}
CARDS = {c["id"]: c for c in (DONE_PROOF, DONE_BARE, LIVE_CARD)}


def voice(name, ts=OLD, ref=None):
    return {"id": name, "ts": ts, "author": "user", "type": "request", "text": "x " + name,
            "link": {"type": "card", "ref": ref} if ref else None}


REQUEST_TEXT = "Prepare the quotation for the clinic platform with a price next to every feature"
LINKED_CARD = {"id": "a" * 36, "status": "done", "archived": True, "deliveryCommit": "feed42", "created_at": "2030-03-17T01:20:00Z",
               "text": "Quotation clinic platform", "description": "Price next to every feature, quotation to prepare"}
CARDS[LINKED_CARD["id"]] = LINKED_CARD
SESSION = {"id": "claude-code:x/1234abcd", "first": dt.datetime(2030, 3, 17, 1, 5, tzinfo=dt.timezone.utc),
           "last": dt.datetime(2030, 3, 17, 2, 0, tzinfo=dt.timezone.utc),
           "turns": [{"ts": dt.datetime(2030, 3, 17, 1, 30, tzinfo=dt.timezone.utc), "role": "assistant", "tools": True,
                      "text": "I wrote the quotation for the clinic platform, with the price next to every feature"}]}


def at(minute):
    return dt.datetime(2030, 3, 17, 1, minute, tzinfo=dt.timezone.utc)


def session_of(sid, *turns):
    """turns: (minute, tools, text). The session spans the window after the request."""
    return {"id": sid, "first": at(5), "last": at(59),
            "turns": [{"ts": at(m), "role": "assistant", "tools": tools, "text": text} for m, tools, text in turns]}


OTHER_WORK = session_of("own-other", (30, True, "I fixed the colour of the buttons in the login page"))
SCATTERED = session_of("par-scattered", (30, True, "I read the quotation of the platform again"),
                       (40, True, "I looked at the clinic and the price"), (50, True, "I moved the feature next to the menu"))
OWN_SCATTERED = dict(SCATTERED, id="own-scattered")
PARALLEL_OTHER = session_of("par-other", (30, True, "I fixed the colour of the buttons in the login page"))
SHORT_OWN = session_of("own-short", (30, True, "The customer has the previous quotation, now I do something else"))
SESSIONS = {"onlysession": [SESSION], "ownother": [OTHER_WORK], "parallelother": [PARALLEL_OTHER],
            "scatteredparallel": [SCATTERED], "scatteredown": [OWN_SCATTERED], "shortrequest": [SHORT_OWN]}


def asked(name, text, **extra):
    return dict(voice(name), text=text, **extra)


NEW_CASES = [
    ("card with its commit", asked("cardcommit", REQUEST_TEXT), "done"),
    ("session only", asked("onlysession", REQUEST_TEXT, session=SESSION["id"]), "done"),
    ("nothing at all", asked("nothing", "Check the shop for the best desk lamp"), "lost"),
    # Negatives: a session that did not carry out the request must never give it "done".
    ("own session, work on something else", asked("ownother", REQUEST_TEXT, session="own-other"), "review"),
    ("parallel session, work on something else", asked("parallelother", REQUEST_TEXT), "lost"),
    ("scattered terms, parallel", asked("scatteredparallel", REQUEST_TEXT), "review"),
    ("scattered terms, own", asked("scatteredown", REQUEST_TEXT, session="own-scattered"), "review"),
    ("short request, own", asked("shortrequest", "Check the customer quotation", session="own-short"), "review"),
]
CASES = [
    ("archived", voice("archived", ref="f" * 36), "lost"),
    ("withoutproof", voice("withoutproof", ref=DONE_BARE["id"]), "lost"),
    ("withproof", voice("withproof", ref=DONE_PROOF["id"]), "done"),
    ("alive", voice("alive", ref=LIVE_CARD["id"]), "alive"),
    ("old", voice("old"), "lost"),
    ("recent", voice("recent", ts=RECENT), "alive"),
    ("rejected", voice("rejected"), "rejected"),
]
OVERRIDES = {"rejected": {"id": "rejected", "outcome": "rejected", "why": "not needed", "premise": "the server does not change"}}


def run(classify):
    ok = True
    for name, v, expected in CASES + NEW_CASES:
        # The "session only" case has no card: the registry finds it only when the card is really missing.
        cards = {k: c for k, c in CARDS.items() if k != LINKED_CARD["id"]} if name != "card with its commit" else CARDS
        got = classify(v, cards, OVERRIDES, NOW, SESSIONS.get(v["id"], []), [])[0]
        print(("OK   " if got == expected else "FAIL ") + name + " -> " + got + " (expected " + expected + ")")
        ok &= got == expected
    return ok


def no_links(voice, cards, sessions, commits):
    return []


def broken_classify(v, cards, overrides, now, sessions=(), commits=()):
    """Mutant: the checks on archived card, closed without proof and old requests are gone."""
    return "alive", "mutant"


def main(argv):
    # Wider mutants: each widens a threshold and must make a negative case fall.
    for flag, patch in (("--mutation-minshared", {"MIN_SHARED": 0, "MIN_REQUEST_TERMS": 0}),
                        ("--mutation-own-with-tools", {"MIN_SHARED": 0, "CERTAIN_SESSION": 0.0, "MIN_REQUEST_TERMS": 0}),
                        ("--mutation-one-term", {"MIN_SHARED": 1, "CERTAIN_SESSION": 0.01, "MIN_REQUEST_TERMS": 0})):
        if flag in argv:
            for key, value in patch.items():
                setattr(linking, key, value)
    mutated = "--mutation" in argv
    if "--mutation-linking" in argv:
        linking.find_links = no_links  # without linking the two new "done" cases must fall
    ok = run(broken_classify if mutated else outcomes.classify)
    results = outcomes.evaluate([c[1] for c in CASES], CARDS, OVERRIDES, NOW)
    lost = outcomes.lost_for_note(results, NOW, set(), {"archived"})
    flagged = any(i["id"] == "archived" for i in lost)
    print(("OK   " if flagged else "FAIL ") + "archived is reported to the note")
    # A lost request never seen in the previous run does not go to the note: it must stay stable for one run.
    unstable = outcomes.lost_for_note(results, NOW, set(), set())
    print(("OK   " if not unstable else "FAIL ") + "new lost request is not reported on the first run")
    return 0 if ok and flagged and not unstable else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
