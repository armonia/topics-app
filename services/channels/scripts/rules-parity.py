#!/usr/bin/env python3
"""Parity proof: the rule texts a given git ref wired in the source equal the instance files in a rules dir.

Usage: rules-parity.py <git-ref> <rules-dir>   (exit 0 = identical, 1 = a text differs or is missing)
"""
import re
import subprocess
import sys

TEXTS = {
    "ATTILIO_ONLY": "owner-only", "WALL_LIMITS": "wall-limits", "QUADRA_NOTE": "quadra-note",
    "BUDGET_STOP": "budget-stop", "GROUP_WORK_RULES": "group-work-rules", "OWNER_REMINDER": "owner-reminder",
    "SEND_REMINDER": "send-reminder", "STOPPED_TEXT": "stopped-text",
}
SOURCES = ["tools/jarvis-channels/src/engine.rs", "tools/jarvis-channels/src/turn.rs"]


def unescape(body):
    out, i = "", 0
    while i < len(body):
        if body[i] != "\\":
            out += body[i]
            i += 1
            continue
        nxt = body[i + 1]
        if nxt == "\n":  # line continuation: drop the newline and the next line's indent
            i += 2
            while i < len(body) and body[i] in " \t\n":
                i += 1
            continue
        out += {"n": "\n", '"': '"', "\\": "\\", "t": "\t"}.get(nxt, "\\" + nxt)
        i += 2
    return out


def main(ref, rules_dir):
    src = "".join(subprocess.check_output(["git", "show", f"{ref}:{p}"]).decode() for p in SOURCES)
    bad = 0
    for const, key in TEXTS.items():
        m = re.search(r'pub const %s: &str = "(.*?)(?<!\\)";\n' % const, src, re.S)
        if not m:
            print(f"{key}: constant not found in {ref}")
            bad += 1
            continue
        try:
            got = open(f"{rules_dir}/{key}.md").read().rstrip("\n")
        except OSError:
            print(f"{key}: file missing")
            bad += 1
            continue
        if got != unescape(m.group(1)):
            print(f"{key}: differs")
            bad += 1
    print("parity ok" if not bad else f"{bad} text(s) differ")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:3]))
