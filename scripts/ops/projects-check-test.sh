#!/bin/sh
cd "$(dirname "$0")" || exit 1
# Self-test: a clean fixture passes, a dirty one fails with 3 errors.
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
cat > "$d/ok.json" <<J
{"projects":[{"name":"a","slug":"a","path":"/x/a","archived":false}],"tasks":[{"projectId":"a-abc123","status":"todo"}],"pinned":["project:/x/a"]}
J
cat > "$d/bad.json" <<J
{"projects":[{"name":"a","slug":"a","path":"/x/a","archived":false},{"name":"A","slug":"a2","path":"/y/a","archived":false},{"name":"b","slug":"b","path":"/x/b","archived":true}],"tasks":[],"pinned":["project:/x/a","project:/x/b"]}
J
./projects-check --fixture "$d/ok.json" >/dev/null || { echo "FAIL ok"; exit 1; }
n=$(./projects-check --fixture "$d/bad.json" | wc -l)
[ "$n" -eq 3 ] || { echo "FAIL bad: $n"; exit 1; }
cat > "$d/path.json" <<J
{"projects":[{"name":"Acme","slug":"acme","path":"/x/acme-site","archived":false}],"tasks":[{"projectId":"acme-site-by6e23","status":"todo"}],"pinned":["project:/x/acme-site"]}
J
./projects-check --fixture "$d/path.json" >/dev/null || { echo "FAIL path match"; exit 1; }
# Pinned state stored wrapped in {"value": ...} (twice) must still be read.
cat > "$d/wrapped.json" <<J
{"projects":[{"name":"b","slug":"b","path":"/x/b","archived":true}],"tasks":[],"sidebarState":{"value":{"value":{"pinnedItems":["project:/x/b"]}}}}
J
./projects-check --fixture "$d/wrapped.json" >/dev/null && { echo "FAIL wrapped state not read"; exit 1; }
echo "ok"
