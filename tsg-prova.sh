#!/bin/bash
# tsg-prova.sh (02/01): la prova del guardiano con la cura, poi con gli script di prima (deve cadere)
set -u
cd native/turn-host || exit 90
export CARGO_TERM_COLOR=never
echo "=== con la cura"; cargo test --bin turn-host chat_process_tests 2>&1 | grep -E "^test |test result|error(\[|:)|panicked" | tail -24
cp src/shell/guard.sh /tmp/g.new; cp src/shell/preamble.sh /tmp/p.new
cp ../../tsg-old/guard.sh src/shell/guard.sh; cp ../../tsg-old/preamble.sh src/shell/preamble.sh
echo "=== con gli script di prima"; cargo test --bin turn-host asking_whether 2>&1 | grep -E "^test |test result|error(\[|:)|panicked|left|right" | cut -c1-260 | tail -10
cp /tmp/g.new src/shell/guard.sh; cp /tmp/p.new src/shell/preamble.sh
echo "=== fine"
