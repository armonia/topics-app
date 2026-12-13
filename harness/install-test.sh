#!/bin/bash
# Bar of install.sh: a second run changes nothing, and a hook whose target is gone is caught.
I="$(dirname "$0")/install.sh"; T=$(mktemp -d); bad=0
trap 'rm -rf "$T"' EXIT
ok() { [ "$1" = "$2" ] || { echo "WRONG: $3 (got $1, wanted $2)"; bad=1; }; }
"$I" --target "$T" >/dev/null; ok $? 0 "first install"
"$I" --target "$T" --dry-run >/dev/null; ok $? 0 "dry-run after one round has no differences"
echo "# hand edit" >> "$T/agents/scout.md"
"$I" --target "$T" --dry-run >/dev/null; ok $? 1 "dry-run sees a drifted file"
"$I" --target "$T" >/dev/null; "$I" --target "$T" --dry-run >/dev/null; ok $? 0 "install repairs the drift"
# missing hook target
jq -n --arg c "$T/hooks/block-coauthor.sh" '{hooks:{PreToolUse:[{hooks:[{type:"command",command:$c}]}]}}' > "$T/settings.json"
"$I" --target "$T" --check >/dev/null; ok $? 0 "target present"
rm "$T/hooks/block-coauthor.sh"
out=$("$I" --target "$T" --check); ok $? 1 "missing target is reported"
echo "$out" | grep -q "MISSING hook target" || { echo "WRONG: no MISSING line"; bad=1; }
[ $bad = 0 ] && echo "install ok"; exit $bad
