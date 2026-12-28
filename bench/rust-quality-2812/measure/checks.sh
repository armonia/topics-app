#!/bin/bash
# usage: checks.sh   (from inside the topics-app repository)
# Prints, for each check named in the report, the line that decides which files it reads.
C=d7f28e5863ec982e3693d1f92088b7d274955a31
for at in check-bloat.ts:68 check-comment-language.ts:55 check-security.ts:174 check-nul-bytes.ts:29 check-dup.ts:31 \
  lint.ts:27 check-any-budget.ts:42 check-identifier-language.ts:80 check-emdash.ts:41 check-ui-isolation.mjs:66 \
  check-eslint-disable.ts:43 check-e2e-sleeps.ts:58 check-spec-coverage.ts:270 start-test-server.sh:281; do
  f=scripts/${at%:*}; l=${at#*:}
  printf '%s:%s\t%s\n' "$f" "$l" "$(git show $C:$f | sed -n ${l}p | sed 's/^ *//')"
done
printf 'stryker.config.mjs:22\t%s\n' "$(git show $C:stryker.config.mjs | sed -n 22p | sed 's/^ *//')"
