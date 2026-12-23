/**
 * Which shell lines the reviewer lets through without a model call.
 * @covers PERMPOL-03
 */
import { describe, expect, test } from "bun:test";
import { fixedVerdict } from "../../server/lib/permission-reviewer";
import { isReadOnlyShell } from "../../server/lib/shell-read-only";

describe("PERMPOL-03 pure reads from the closed list pass without the model", () => {
  test.each([
    "git status --short", "git diff HEAD~1 -- server/a.ts", "git log --oneline -5", "git show HEAD:server/a.ts",
    "git branch --list 'claude/*'", "git rev-parse HEAD", "git ls-files server", "git merge-base HEAD origin/main", "git --no-pager log -3",
    "gh pr view 5160 --json state -q .state", "gh pr checks 5160", "gh pr list --state open",
    "ls -la server", "cat server/a.ts", "head -20 a.ts", "tail -n 5 a.ts", "wc -l a.ts", "stat a.ts", "pwd", "date", "date +%H:%M",
    "grep -n 'foo|bar' a.ts", "rg -n useState client/src", "sed -n '10,20p' a.ts", "sed -n '/start/,/end/p' a.ts",
    "git log --oneline | head -5", "cat a.ts | grep foo | wc -l", "git status && git diff; ls 2>/dev/null", "grep foo a.ts 2>&1 | head",
  ])("%s", (line) => {
    expect(isReadOnlyShell(line)).toBe(true);
    expect(fixedVerdict({ toolName: "Bash", input: { command: line }, cwd: "/work/repo" })).toMatchObject({ verdict: "allow", source: "fixed" });
  });
});

describe("PERMPOL-03 anything else is not a read, and reaches the model", () => {
  const cases: Record<string, string[]> = {
    "writes to a file": ["cat a.ts > b.ts", "git diff >> out.txt", "ls &> out.txt", "cat a | tee b", "git diff --output=x", "git log --outp=x", "sed -i 's/a/b/' f", "sed -n '1p' f -i", "sed -n 'w out' f"],
    "runs something": ["ls | xargs cat", "find . -name x", "find . -exec cat {} +", "sh -c 'ls'", "bash -c ls", "git -c core.pager=x log", "git -C /other status", "git diff --ext-diff", "git show --textconv", "rg --pre cat foo", "rg --hostname-bin x foo", "eval ls", "sed 's/a/b/e' f", "sed -n 'e id' f"],
    "a sed script that hides a command behind the end of a pattern": [String.raw`sed -n '/x\/,/w out/p' f`, String.raw`sed -n '/x\/,/e id;/p' f`, "sed -n '/[/]x/p' f"],
    "substitution, variables and globs": ["cat $(ls)", "cat `ls`", "cat <(ls)", "cat $FILE", 'cat "$HOME/x"', "cat *.ts", "cat {a,b}", "cat ~other/x", "cat x=~/y"],
    "an environment prefix, a wrapper or a path in front": ["PAGER=x git log", "env ls", "sudo ls", "time ls", "/tmp/ls", "./cat a"],
    "shapes other than a plain chain": ["ls &", "(ls)", "{ ls; }", "for f in a; do cat a; done", "f() { ls; }", "cat < a", "cat <<E\nx\nE", "ls |& cat", "cat 'a", ""],
    "not on the list": ["bun test", "bun run check:bloat", "npm test", "echo hi", "awk 1 a", "git push", "git branch new", "git branch --list -m x", "git stash", "gh pr merge 1", "gh pr view 1 --web", "gh pr view -w", "gh api x", "gh pr view 1 --json state -q env.X", "date 0101", "ls && bun test"],
    "secrets": ["cat ~/.ssh/id_ed25519", "ls ~/.ssh", "cat .env", "cat server/.env.local", "git show HEAD:.env", "cat .dev.vars", "cat server.key", "head cert.pem", "cat ~/.aws/credentials", "cat ~/.npmrc", "cat ~/.config/gh/hosts.yml", "cat ~/.claude.json", "cat .git/config", "cat ~/.codex/auth.json", "cat api_token.txt", String.raw`cat .e\nv`, "cat '.en''v'", "ls | grep token"],
    "a search that opens files nobody named": ["grep -rn foo .", "grep -nR foo .", "grep --recursive foo .", "grep --rec foo .", "rg --hidden foo", "rg -uu foo", "rg --no-ignore foo"],
  };
  test.each(Object.entries(cases))("%s", (_name, lines) => {
    expect(lines.filter(isReadOnlyShell)).toEqual([]);
  });

  test("a fixed refusal still comes first", () => {
    expect(fixedVerdict({ toolName: "Bash", input: { command: "pgrep node -f" }, cwd: "/work/repo" })).toMatchObject({ verdict: "deny" });
  });
});
