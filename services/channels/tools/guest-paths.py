#!/usr/bin/env python3
# The folders of the walled groups (`rules.groups[].paths`), written into the config that is in service right now.
# Usage: guest-paths.py <config.json> <guest-paths.json> <out.json>
#
# Until 16/12 the config with the paths was prepared days before the install, from a copy of the config of that day: by
# the install, production had four rules more and other `channels`, and the prepared file would have dropped them.
# `cutover.sh install` runs this on the config in service at that moment. It never writes its input, is idempotent, and
# refuses (exit 1, nothing written) when a rule of the list is missing or when the result differs from the input in
# anything else than `paths` and the copies it adds. The output keeps the format of the service (indent 2, no final newline).
#
# guest-paths.json (in the state folder, next to config.json: it names chats and project folders, so it is not in the repo):
#   {"rules":  [{"channel": "discord", "chat": "...", "account": "visione", "paths": ["~/Projects/..."]}],
#    "copies": [{"channel": "discord", "chat": "...", "from": "categoria:...", "space": "...", "paths": ["~/Projects/..."]}]}
# `rules`: rules that exist, found by (channel, account, chat). `copies`: chats covered today by a category rule or by
# "*", which get a rule of their own, an exact copy of the one that covers them (a chat's own rule replaces the other,
# so without the copy it would lose system, denied, mention...), inserted right after it.
import copy
import json
import os
import sys


def fail(msg):
    print(f"guest-paths: {msg}", file=sys.stderr)
    sys.exit(1)


def find(groups, channel, chat, account=None, space=None):
    return [g for g in groups if g.get("channel") == channel and g.get("chat") == chat and g.get("account") == account
            and (space is None or g.get("space", space) == space)]


def apply(config, spec):
    out = copy.deepcopy(config)
    groups = out["rules"]["groups"]
    for r in spec.get("rules", []):
        hits = find(groups, r["channel"], r["chat"], r.get("account"))
        if len(hits) != 1:
            fail(f"regola {'mancante' if not hits else 'doppia'}: {r['channel']} {r.get('account') or '-'} {r['chat']}")
        hits[0]["paths"] = list(r["paths"])
    for c in spec.get("copies", []):
        own = find(groups, c["channel"], c["chat"], None, c.get("space"))
        if own:
            own[0]["paths"] = list(c["paths"])
            continue
        parent = find(groups, c["channel"], c["from"], None, c.get("space"))
        if len(parent) != 1:
            fail(f"regola da copiare non univoca per {c['chat']}: {c['from']} ({len(parent)})")
        rule = copy.deepcopy(parent[0])
        rule.pop("paths", None)
        rule["chat"] = c["chat"]
        if c.get("space"):
            rule["space"] = c["space"]
        rule["paths"] = list(c["paths"])
        groups.insert(groups.index(parent[0]) + 1, rule)
    return out


def bare(g, drop=("paths",)):
    return {k: v for k, v in g.items() if k not in drop}


def check(before, after):
    """Only `paths` change; an added rule is a copy of the rule right before it, apart from chat, space and paths."""
    if bare(before, ("rules",)) != bare(after, ("rules",)) or bare(before["rules"], ("groups",)) != bare(after["rules"], ("groups",)):
        fail("il risultato cambia altro oltre alle paths")
    old = [bare(g) for g in before["rules"]["groups"]]
    new = after["rules"]["groups"]
    i = 0
    for n, g in enumerate(new):
        if i < len(old) and bare(g) == old[i]:
            i += 1
            continue
        if n == 0 or bare(new[n - 1], ("paths", "chat", "space")) != bare(g, ("paths", "chat", "space")):
            fail(f"regola {g.get('channel')} {g.get('chat')} cambiata oltre alle paths")
    if i != len(old):
        fail("una regola della config è sparita")


def main():
    if len(sys.argv) != 4:
        fail("uso: guest-paths.py <config.json> <guest-paths.json> <out.json>")
    src, spec_path, dst = sys.argv[1:]
    if os.path.realpath(dst) == os.path.realpath(src):
        fail("l'uscita non può essere l'ingresso")
    with open(src) as f:
        config = json.load(f)
    with open(spec_path) as f:
        spec = json.load(f)
    out = apply(config, spec)
    check(config, out)
    tmp = dst + ".tmp"
    with open(tmp, "w") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    os.replace(tmp, dst)
    added = len(out["rules"]["groups"]) - len(config["rules"]["groups"])
    print(f"paths: {sum(1 for g in out['rules']['groups'] if 'paths' in g)} regole con cartelle, {added} regole copiate")


if __name__ == "__main__":
    main()
