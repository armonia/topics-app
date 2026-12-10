#!/usr/bin/env python3
"""Links a request to whatever carried it out: cards, sessions, commits.

Pure functions: the data comes from evidence.py. Every link is "certain" or "probable":
only a certain link decides an outcome (done, alive); a probable one leaves "review", never "lost".
"""
import datetime as dt
import functools

import registry

CARD_BEFORE = dt.timedelta(hours=1)  # the card is born after the request, with some margin for clocks
CARD_AFTER = dt.timedelta(days=3)
SESSION_AFTER = dt.timedelta(hours=6)
CERTAIN_CARD = 0.45  # share of the request terms found in the card text
PROBABLE_CARD = 0.25
CERTAIN_SESSION = 0.30
PROBABLE_SESSION = 0.15
MIN_SHARED = 3  # under three shared terms the similarity is chance


@functools.lru_cache(maxsize=None)
def tokens(text):
    return frozenset(registry.text_tokens(text))  # the same card or turn is read again for every request


def coverage(request, other):
    """Share of the request terms found in `other` (text or set of terms), and how many they are."""
    wanted = tokens(request)
    if not wanted:
        return 0.0, 0
    shared = wanted & (other if isinstance(other, frozenset) else tokens(other))
    return len(shared) / len(wanted), len(shared)


def parse_ts(value):
    return registry.parse_datetime(value) if value else None


def card_links(voice, cards, commits):
    stamp = parse_ts(voice.get("ts"))
    if stamp is None:
        return []
    cited = {c["sha"] for c in commits if voice["id"] in c.get("message", "")}
    links = []
    for card in cards.values():
        made = parse_ts(card.get("created_at"))
        text = " ".join([str(card.get("text") or card.get("title") or ""), str(card.get("description") or ""),
                         str(card.get("created_source") or "")])
        if voice["id"] in text or (card.get("deliveryCommit") and card["deliveryCommit"] in cited):
            links.append(("certain", 1.0, "card", card["id"]))
            continue
        if made is None or not (stamp - CARD_BEFORE <= made <= stamp + CARD_AFTER):
            continue
        quote = str(voice.get("quote") or "")
        score, shared = coverage(voice.get("text", ""), text)
        if quote:
            score_quote, shared_quote = coverage(quote, text)
            if score_quote > score:
                score, shared = score_quote, shared_quote
        if shared < MIN_SHARED:
            continue
        if score >= CERTAIN_CARD:
            links.append(("certain", score, "card", card["id"]))
        elif score >= PROBABLE_CARD:
            links.append(("probable", score, "card", card["id"]))
    return links


MIN_REQUEST_TERMS = 5  # under five terms a session alone is not enough: two shared words are chance


def best_turn(voice, turns):
    """The turn whose work covers the request most: terms are looked for inside ONE turn, never in the union of turns."""
    best = (0.0, 0, False)
    for turn in turns:
        score, shared = coverage(voice.get("text", ""), turn["text"])
        if (score, shared) > best[:2]:
            best = (score, shared, bool(turn.get("tools")))
    return best


def session_links(voice, sessions):
    stamp = parse_ts(voice.get("ts"))
    if stamp is None:
        return []
    links = []
    for session in sessions:
        if session["last"] <= stamp or session["first"] > stamp + SESSION_AFTER:
            continue
        turns = sorted((t for t in session["turns"] if t["role"] == "assistant" and stamp < t["ts"] <= stamp + SESSION_AFTER),
                       key=lambda t: t["ts"])
        if not turns:
            continue
        worked = any(t.get("tools") for t in turns)
        answered = any(t["text"].strip() not in ("", "NO_REPLY") for t in turns)
        own = session["id"] in (voice.get("session"), voice.get("session_db"))
        explicit = voice["id"] in " ".join(t["text"] for t in turns)
        long_enough = len(tokens(voice.get("text", ""))) >= MIN_REQUEST_TERMS
        # A session that is not the request's own counts only from the first turn after the request, or if it names the request.
        window = turns if own or explicit else turns[:1]
        score, shared, worked_there = best_turn(voice, window)
        certain = CERTAIN_SESSION * (0.67 if own else 1)
        if explicit:
            links.append(("certain", 1.0, "session", session["id"]))
        elif worked_there and long_enough and score >= certain and shared >= MIN_SHARED:
            links.append(("certain", score, "session", session["id"]))
        else:
            best_all = best_turn(voice, turns)
            probable = PROBABLE_SESSION * (0.5 if own else 1)
            if (best_all[0] >= probable and best_all[1] >= MIN_SHARED - 1) or (own and (worked or answered)):
                links.append(("probable", best_all[0], "session", session["id"]))
    return links


def find_links(voice, cards, sessions, commits):
    links = card_links(voice, cards, commits) + session_links(voice, sessions)
    return sorted(links, key=lambda item: (item[0] != "certain", -item[1]))
