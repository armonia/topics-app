/**
 * Which reads the reviewer lets through without a model call: shell lines from a
 * closed list, on the agent's own files, and the CLI's own read tools.
 * @covers PERMPOL-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fixedVerdict } from "../../server/lib/permission-reviewer";
import { isReadOnlyShell } from "../../server/lib/shell-read-only";

// Not under /tmp: /tmp is a place of its own in the rule.
const base = realpathSync(mkdtempSync(join(import.meta.dir, "../../node_modules/.reads-")));
const own = join(base, "card");
const spare = mkdtempSync("/tmp/reads-spare-");
beforeAll(() => {
  for (const dir of ["card/server/lib", "card/settings", "card/nested/.git", "card-2", "outside"]) mkdirSync(join(base, dir), { recursive: true });
  for (const file of ["card/a.ts", "card/b.ts", "card/server/lib/x.ts", "card/settings/.env", "card/.env", "card/server.key.bak", "card/gcp-key.json", "card/api_token.txt", "card/notes [1].md", "outside/a.ts", "card-2/a.ts"]) writeFileSync(join(base, file), "x\n");
  writeFileSync(join(spare, "log.txt"), "x\n");
  writeFileSync(join(spare, "client-secret.txt"), "x\n");
  symlinkSync(join(base, "outside"), join(own, "way-out"));
  symlinkSync(join(own, "settings", ".env"), join(own, "plain.txt"));
  symlinkSync(join(base, "outside", "a.ts"), join(spare, "link.txt"));
  symlinkSync(own, join(base, "alias"));
});
afterAll(() => { rmSync(base, { recursive: true }); rmSync(spare, { recursive: true }); });

const verdict = (command: string): [string, string] => [command, fixedVerdict({ toolName: "Bash", input: { command }, cwd: own })?.verdict ?? "model"];
const passes = (lines: string[]) => { for (const line of lines) expect(verdict(line)).toEqual([line, "allow"]); };
const reviewed = (lines: string[]) => { for (const line of lines) expect(verdict(line)).toEqual([line, "model"]); };
/** The usual line of an agent: into its folder, then the read. */
const at = (...reads: string[]) => reads.map((read) => `cd ${own} && ${read}`);

describe("PERMPOL-03 pure reads from the closed list pass without the model", () => {
  test("after `cd` into the agent's own folder", () => passes([
    ...at(
      "git status --short", "git diff HEAD~1 -- server/lib/x.ts", "git diff origin/main...HEAD --stat", "git log --oneline -5", "git log -n 3 --format='%h %s'", "git show HEAD:server/lib/x.ts",
      "git branch --list 'claude/*'", "git rev-parse --short HEAD", "git ls-files server", "git merge-base HEAD origin/main", "git --no-pager log -3",
      "gh pr view 5160 --json state -q .state", "gh pr checks 5160", "gh pr list --state open",
      "ls", "ls -la server", "cat a.ts", "head -20 a.ts", "tail -n 5 a.ts", "wc -l a.ts b.ts", "stat a.ts", "pwd", "date +%H:%M",
      "grep -n 'foo|bar*' a.ts", "rg -n -A 3 useState server/lib/x.ts", "sed -n '10,20p' a.ts", "sed -n '/start/,/end/p' a.ts",
      "git log --oneline | head -5", "cat a.ts | grep foo | wc -l", "git status && git diff; ls 2>/dev/null", "grep foo a.ts 2>&1 | head",
    ),
    `cd ${own}\ncat a.ts`, `cd ${own}/; ls`, `cd '${own}' && ls`,
  ]));
  test("anywhere, when nothing in it depends on the shell's folder", () => passes(["pwd", "date", `cat ${own}/a.ts`, `cat ${spare}/log.txt | head`, `grep -n x ${own}/a.ts ${spare}/log.txt`]));
});

describe("PERMPOL-03 anything else reaches the model", () => {
  test("the shell's folder is not known: it stays from one call to the next", () => reviewed(["git status", "git log -3", "ls", "cat a.ts", "gh pr view 1", "head -3 server/lib/x.ts", "rg foo a.ts"]));

  test("no other `cd`", () => reviewed([
    `cd ${own}/server && ls`, `cd ${own}/nested && git status`, "cd && ls", "cd - && ls", "cd . && ls", "cd server && ls", "cd ~ && ls", "cd $HOME && ls", `cd "$PWD" && ls`,
    `cd ${own} ${own} && ls`, `cd -P ${own} && ls`, `CDPATH=/x cd ${own} && ls`, `cd ${base}/alias && ls`, `cd ${own}/server/.. && ls`, `cd ${own}/. && ls`, `cd ${own}-2 && ls`, `cd ${base} && ls`, "cd / && ls",
    `cd ${own} && cd server && ls`, `cd ${own} | cat a.ts`, `date || cd ${own} && cat a.ts`, `ls ${own}; cd ${own} && cat a.ts`,
  ]));

  test("a path outside the agent's folder and /tmp, also through a link or `..`", () => reviewed([
    "cat ~/.zshenv", `cat ${homedir()}/.topics-server-env`, "cat /etc/hosts", "ls /", "stat /etc", `cat ${base}/outside/a.ts`, `cat ${base}/card-2/a.ts`, `cat ${spare}/link.txt`,
    ...at("cat ../outside/a.ts", "cat way-out/a.ts", "ls way-out", "ls ..", "git diff /etc/hosts a.ts", "git diff ../outside/a.ts a.ts", "cat missing.ts", "cat server"),
  ]));

  // A credentials file that exists is refused before the model: what holds everywhere is that it never passes.
  test("a credentials file never passes on its own", () => {
    for (const line of ["cat ~/.topics-server-env", "cat ~/.topics/daemon-state.json"]) expect([line, verdict(line)[1] === "allow"]).toEqual([line, false]);
  });

  test("a name of a secret, or a link to one", () => reviewed([
    `cat ${spare}/client-secret.txt`,
    ...at("cat .env", "cat settings/.env", "cat gcp-key.json", "cat server.key.bak", "cat api_token.txt", "cat plain.txt", "head '.en''v'", String.raw`cat .e\nv`, "git show HEAD:.env", "git show HEAD:settings/.env", "git log -3 -- .env", "ls settings/.env", "stat gcp-key.json"),
  ]));

  test("an option that is not on the command's list", () => reviewed(at(
    "rg '' -g '.e*'", "rg '' --glob='.[e]nv'", "rg '' --iglob '.E*' a.ts", "rg --hidden foo a.ts", "rg -uu foo a.ts", "rg --pre cat foo a.ts", "rg -f a.ts b.ts", "rg --no-ignore x a.ts",
    "grep --filter='*:cat' x a.ts", "grep --save-config x a.ts", "grep -rn foo .", "grep -f a.ts b.ts", "grep --include=x foo a.ts", "grep -z foo a.ts",
    "git log -p", "git log -p --all -- '.e*'", "git log --all", "git log --output=x", "git log --outp=x", "git log --format=%GG", "git log --format=%+GK", "git log --format=%-GK", "git show '--format=% GK'", "git diff --ext-diff", "git show --textconv", "git diff --no-index a.ts b.ts", "git -c core.pager=x log", "git -C /x status", "git --git-dir=/x log",
    "git branch new", "git branch --list -m x", "sed -i 's/a/b/' a.ts", "sed -n '1p' a.ts -i", "sed -n -e 1p a.ts", "sed 1p a.ts", "tail -f a.ts", "ls -R", "cat -Z a.ts", "date 0101", "date -s x",
    "gh pr view 1 --web", "gh pr view 1 --json state -q env.X", "gh pr view 1 --json state --jq '$ENV'", "gh pr view 1 -R other/repo", "gh pr merge 1", "gh api x",
  )));

  test("a search or a read that does not name its files, and any glob", () => reviewed(at("rg foo", "rg foo server", "grep foo", "grep foo server", "cat *.ts", "cat '*.ts'", "cat {a,b}.ts", "cat 'notes [1].md'", "git log -- '*.ts'", "git diff -- ':(glob)**'", "git ls-files ':/'", "cat")));

  test("a sed script that hides a command", () => reviewed(at(String.raw`sed -n '/x\/,/w out/p' a.ts`, String.raw`sed -n '/x\/,/e id;/p' a.ts`, "sed -n '/[/]x/p' a.ts", "sed -n 'w out' a.ts", "sed -n 'e id' a.ts")));

  test("writes, substitutions, prefixes, wrappers, other shapes, other commands", () => reviewed(at(
    "cat a.ts > b.ts", "git diff >> out.txt", "ls &> o", "cat a.ts | tee b.ts", "ls | xargs cat", "find . -name x", "sh -c ls", "cat $(ls)", "cat `ls`", "cat <(ls)", "cat $FILE", 'cat "$HOME/x"',
    "PAGER=x git log", "env ls", "sudo ls", "time ls", "/bin/ls", "ls &", "(ls)", "{ ls; }", "for f in a; do cat a.ts; done", "cat < a.ts", "ls |& cat", "bun test", "echo hi", "awk 1 a.ts", "git push", "ls && bun run build",
  )));

  test("without a folder of the agent only /tmp is known", () => {
    expect(isReadOnlyShell(`cd ${own} && ls`)).toBe(false);
    expect(isReadOnlyShell(`cat ${own}/a.ts`, null)).toBe(false);
    expect(isReadOnlyShell(`cat ${spare}/log.txt`, null)).toBe(true);
  });
  test("a fixed refusal still comes first", () => expect(verdict("pgrep node -f")[1]).toBe("deny"));
});

describe("PERMPOL-03 the CLI's own read tools", () => {
  const tool = (toolName: string, input: Record<string, unknown>) => fixedVerdict({ toolName, input, cwd: own })?.verdict ?? "model";
  test("one named file passes, in the agent's folder and elsewhere", () => {
    for (const file_path of [join(own, "a.ts"), "a.ts", "/etc/hosts", join(base, "outside/a.ts"), "~/Projects/x/a.ts"]) expect([file_path, tool("Read", { file_path })]).toEqual([file_path, "allow"]);
    expect(tool("Grep", { pattern: "x" })).toBe("allow");
    expect(tool("Grep", { pattern: "x", path: own, glob: "**/*.{ts,tsx}" })).toBe("allow");
    expect(tool("Grep", { pattern: "x", path: join(base, "outside/a.ts") })).toBe("allow");
    expect(tool("Glob", { pattern: "**/*.ts" })).toBe("allow");
    expect(tool("TodoWrite", { todos: [] })).toBe("allow");
  });
  test("a secret or a state file of the home reaches the model", () => {
    for (const file_path of [
      "~/.topics-server-env", `${homedir()}/.topics-server-env`, "~/.topics/daemon-state.json", "~/.zshenv", "~/.ssh/config", " ~/.zshenv", "~/.config/stripe/config.toml", "~/.config/rclone/rclone.conf", "~/.claude/.credentials.json", "~/x/../.zshenv",
      join(own, ".env"), "settings/.env", join(own, "plain.txt"), "gcp-key.json", "server.key.bak", "/x/client_secret.json", "/x/.env.local",
    ]) expect([file_path, tool("Read", { file_path })]).toEqual([file_path, "model"]);
    expect(tool("NotebookRead", { notebook_path: "~/.ssh/x.ipynb" })).toBe("model");
    expect(tool("Glob", { pattern: "**/.env*" })).toBe("model");
  });
  test("a search that opens files nobody named reaches the model", () => {
    for (const glob of [".e*", ".[e]nv", "*", "*.json", "**/.env", "{.env,a.ts}"]) expect([glob, tool("Grep", { pattern: "x", path: own, glob })]).toEqual([glob, "model"]);
    for (const path of ["~", "/", join(base, "outside"), join(own, "way-out")]) expect([path, tool("Grep", { pattern: "x", path })]).toEqual([path, "model"]);
  });
});
