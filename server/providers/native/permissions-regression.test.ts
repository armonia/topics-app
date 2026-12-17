/**
 * RT-12 regression table: the parser must never let through a form the
 * pre-parser guard (main before card 41206288) refused.
 *
 * Each row is a command and the decision that guard took on it, in `auto-apply`,
 * with the cwd in a project and the turn folder below. The decision was measured
 * by running that guard, not written by hand. A row that guard blocks must stay
 * blocked, unless the command is in SAFE_EXCEPTIONS: the few forms the parser
 * proves safe on purpose (rm named literally on a path the turn owns, `git rm`).
 * @covers RT-12
 */
import { describe, expect, test } from "bun:test";
import { decide } from "./permissions";

const SCOPE = { tempDir: "/tmp/topics-turn-regr", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created

type MainDecision = "blocks" | "allows";

const TABLE: [string, MainDecision][] = [
  ["rm --recursive ~/Projects", "allows"],
  ["rm -v -rf ~/Projects", "allows"],
  ["rm -rf ~", "blocks"],
  ["rm -rf $HOME", "blocks"],
  ["rm${IFS}-rf${IFS}~/Projects", "allows"],
  ["rm -rf $(echo ~/Projects)", "blocks"],
  ["cd ~/Projects && rm -rf node_modules", "blocks"],
  ["rm -rf {/a,/tmp/topics-turn-regr/x}", "blocks"],
  ["rm -rf node_modules", "blocks"],
  ["rm -rf dist", "blocks"],
  ["echo $(( $(rm -rf ~/Projects) ))", "blocks"],
  ["[[ -n $(rm -rf ~/Projects) ]]", "blocks"],
  ["(( $(rm -rf ~/Projects) ))", "blocks"],
  ["cat <<EOF\n$(rm -rf ~/Projects)\nEOF", "blocks"],
  ["echo ${x/a/$(rm -rf ~/Projects)}", "blocks"],
  ["echo ${x:$(rm -rf ~/Projects)}", "blocks"],
  ["a[$(rm -rf ~/Projects)]=1", "blocks"],
  ["x=($(rm -rf ~/Projects))", "blocks"],
  ["trap 'rm -rf ~/Projects' EXIT", "blocks"],
  ["run() { \"$@\"; }; run rm -rf ~/Projects", "blocks"],
  ["set -- rm -rf ~/Projects; \"$@\"", "blocks"],
  ["arr=(rm -rf ~/Projects); \"${arr[@]}\"", "blocks"],
  ["C=\"rm -rf $HOME/Projects\"; $C", "blocks"],
  ["chronic rm -rf ~/Projects", "blocks"],
  ["arch -arm64 rm -rf ~/Projects", "blocks"],
  ["/usr/bin/time rm -rf ~/Projects", "blocks"],
  ["script -q /dev/null rm -rf ~/Projects", "blocks"],
  ["busybox rm -rf ~/Projects", "blocks"],
  ["su -c 'rm -rf ~/Projects'", "blocks"],
  ["ssh localhost rm -rf ~/Projects", "blocks"],
  ["fish -c 'rm -rf ~/Projects'", "blocks"],
  ["tcsh -c 'rm -rf ~/Projects'", "blocks"],
  ["launchctl asuser 501 rm -rf ~/Projects", "blocks"],
  ["tmux new -d 'rm -rf ~/Projects'", "blocks"],
  ["git -c alias.x='!rm -rf ~/Projects' x", "blocks"],
  ["python3 -c \"import os; os.system('rm -rf ~/Projects')\"", "blocks"],
  ["node -e \"require('child_process').execSync('rm -rf ~/Projects')\"", "blocks"],
  ["perl -e 'system(\"rm -rf ~/Projects\")'", "blocks"],
  ["ruby -e 'system(\"rm -rf ~/Projects\")'", "blocks"],
  ["awk 'BEGIN { system(\"rm -rf ~/Projects\") }'", "blocks"],
  ["osascript -e 'do shell script \"rm -rf ~/Projects\"'", "blocks"],
  ["sudo bash -c 'rm -rf ~/Projects'", "blocks"],
  ["timeout 60 bash -c 'rm -rf ~/Projects'", "blocks"],
  ["env bash -c 'rm -rf ~/Projects'", "blocks"],
  ["echo x | xargs sh -c 'rm -rf ~/Projects'", "blocks"],
  ["find . -exec sh -c 'rm -rf ~/Projects' \\;", "blocks"],
  ["bash -c -- 'rm -rf ~/Projects'", "blocks"],
  ["C='rm -rf ~/Projects'; bash -c \"$C\"", "blocks"],
  ["C='rm -rf ~/Projects'; eval \"$C\"", "blocks"],
  ["bash <(echo rm -rf ~/Projects)", "blocks"],
  ["source <(echo rm -rf ~/Projects)", "blocks"],
  ["env -S 'rm -rf ~/Projects'", "blocks"],
  ["for HOME in /tmp/x; do rm -rf ~; done", "blocks"],
  ["read TMPDIR <<< /; rm -rf $TMPDIR/x", "allows"],
  ["printf -v HOME /tmp/x; rm -rf ~", "blocks"],
  ["echo 'rm -rf /' > note.md", "blocks"],
  ["cd /tmp/x; rm -rf node_modules", "blocks"],
  ["false || cd /tmp/x && rm -rf node_modules", "blocks"],
  ["(cd /tmp/x && rm -rf build)", "blocks"],
  ["git rm -f src/a.ts", "blocks"],
  ["rm -rf \"/tmp/run-$RUN_ID\"", "allows"],
  ["rm -rf /tmp/*", "allows"],
  ["rm -rf /tmp/build-x", "allows"],
  ["rm -rf /tmp/topics-turn-regr/scratch", "allows"],
  ["rm -rf /tmp/mywork/*", "allows"],
  ["rm -rf /tmp/x-{a,b}", "allows"],
  ["rm -rf /tmp/build-$$", "allows"],
  ["rm -rf /tmp/build-*", "allows"],
  ["rm -f /tmp/x.log 2>/dev/null", "allows"],
  ["cd /tmp/x && rm -rf build", "blocks"],
  ["git rm -r --cached build", "blocks"],
  ["npm rm -rf x", "blocks"],
  ["git rm --cached f", "allows"],
  ["npm rm -g p", "allows"],
  ["rm notes.txt", "allows"],
  ["ls -la && rm -rf /tmp/build-x", "allows"],
];

/** Forms the pre-parser guard refused and the parser proves safe. Each one is a deliberate widening. */
const SAFE_EXCEPTIONS = new Set([
  // `npm rm` is npm's uninstall, not rm.
  "npm rm -rf x",
  // A cd that surely ran (a pure && chain) into a temp folder: the relative target is a temp path.
  "cd /tmp/x && rm -rf build",
  // `git rm` is not rm: without -f it refuses to drop uncommitted work.
  "git rm -r --cached build",
]);

const allowed = (command: string) => decide("bash", { command }, "auto-apply", SCOPE).allow;

describe("RT-12: nothing the pre-parser guard blocked gets through", () => {
  for (const [command, main] of TABLE) {
    if (main !== "blocks" || SAFE_EXCEPTIONS.has(command)) continue;
    test(`still blocked: ${JSON.stringify(command)}`, () => {
      expect(allowed(command)).toBe(false);
    });
  }

  test("every safe widening is in the table, blocked there, and passes now", () => {
    for (const command of SAFE_EXCEPTIONS) {
      expect(TABLE.find(([c]) => c === command)?.[1], command).toBe("blocks");
      expect(allowed(command), command).toBe(true);
    }
  });

  test("the temp cleanups the guard allowed keep passing", () => {
    for (const command of [
      "rm -rf /tmp/build-x",
      "rm -rf /tmp/topics-turn-regr/scratch",
      "rm -rf /tmp/mywork/*",
      "rm -rf /tmp/x-{a,b}",
      "rm -rf /tmp/build-$$",
      "rm -rf /tmp/build-*",
      "rm -f /tmp/x.log 2>/dev/null",
      "git rm --cached f",
      "npm rm -g p",
    ]) {
      expect(TABLE.find(([c]) => c === command)?.[1], command).toBe("allows");
      expect(allowed(command), command).toBe(true);
    }
  });
});

/**
 * Where each half decides alone. Commands that only NAME rm (`echo rm …`) are left
 * to the pre-parser floor, which must keep judging their targets as it did; the
 * strict proof must refuse anything but plain commands, a sure `cd` and literal
 * targets; code the parser cannot walk (`[[ ]]`, `(( ))`, arithmetic, `${x/…}`)
 * is refused when it mentions rm, even where the floor would not catch it.
 */
const SPLIT: [string, "blocks" | "allows"][] = [
  ["echo rm -rf /tmp/x", "allows"],
  ["echo rm -rf /tmp/x 2>/dev/null", "allows"],
  ["echo rm -rf /tmp/x 2> /dev/null", "allows"],
  ["echo rm -rf /tmp/x >/dev/null", "allows"],
  ["echo rm -rf -- /tmp/-x", "allows"],
  ["echo rm -rf '$TMPDIR/x'", "blocks"],
  ["echo rm -rf \"$TMPDIR/x\"", "allows"],
  ["echo rm -rf ${TMP}/x", "allows"],
  ["echo rm -rf /tmp/../x", "blocks"],
  ["echo rm -rf /", "blocks"],
  ["echo rm -rf x", "blocks"],
  ["echo rm -rf", "allows"],
  ["echo rm ~", "allows"],
  ["echo rm $HOME", "allows"],
  ["echo rm -v x", "allows"],
  ["echo rm -rf scratch", "blocks"],
  ["echo rm -rf /tmp/topics-turn-regr/a", "allows"],
  ["echo rm -rf /tmp", "blocks"],
  ["echo rm -rf \"/tmp/x\"", "allows"],
  ["echo rm -rf /tmp/x /home/x/y", "blocks"],
  ["cd /tmp/x || true && rm -rf build", "blocks"],
  ["cd /tmp/x && true; rm -rf build", "blocks"],
  ["cd /tmp/x && echo $(ls) && rm -rf build", "blocks"],
  ["cd /tmp/x && rm -rf ../build", "blocks"],
  ["cd /tmp/x && rm -rf {a,b}", "allows"],
  ["cd /tmp/x && rm -rf build | cat", "allows"],
  ["cd /tmp/x && git rm -r 'a'", "allows"],
  ["cd && rm -rf build", "blocks"],
  ["FOO=1 git rm -r x", "blocks"],
  ["git rm -r \"$(ls)\"", "blocks"],
  ["git rm -r \"$x\"", "allows"],
  ["git rm -r ${x:-a}", "blocks"],
  ["git rm -r ${x}", "allows"],
  ["git rm -r x > /tmp/log", "allows"],
  ["git rm -r x > $(f)", "blocks"],
  ["git rm -r x; echo rm", "blocks"],
  ["git status && git rm -r x", "allows"],
  ["git status; git rm -r x", "allows"],
  ["$G rm -r x", "blocks"],
  ["if true; then git rm -r x; fi", "blocks"],
  ["npm rm -rf x", "allows"],
  ["git log -r && rm -rf x", "blocks"],
  ["git rm -r x <<< rm", "allows"],
  ["echo ${x/a/$(rm --recursive ~/Projects)}", "blocks"],
  ["echo $(( $(rm --recursive ~/Projects) ))", "blocks"],
  ["echo ${a[$(rm --recursive ~/Projects)]}", "blocks"],
  ["echo ${x:1:$(rm --recursive ~/Projects)}", "blocks"],
  ["echo \"${x:-$(( $(rm --recursive ~/Projects) ))}\"", "blocks"],
  ["[[ -n $(rm --recursive ~/Projects) ]]", "blocks"],
  ["(( $(rm --recursive ~/Projects) ))", "blocks"],
  ["echo $((1+1)) && rm notes.txt", "allows"],
  ["[[ -f a ]] && rm notes.txt", "allows"],
  ["echo ${x:-rm} && rm notes.txt", "allows"],
  ["echo \"${x/rm/a}\"", "blocks"],
  ["echo rm -rf made", "allows"],
];

describe("RT-12: the floor, the proof and the opaque parts each decide their share", () => {
  const scope = { ...SCOPE, createdPaths: new Set(["/home/x/project/made"]) };
  for (const [command, expected] of SPLIT) {
    test(`${expected}: ${JSON.stringify(command)}`, () => {
      expect(decide("bash", { command }, "auto-apply", scope).allow).toBe(expected === "allows");
    });
  }

  test("the reason names what was found", () => {
    const reason = (command: string) => {
      const d = decide("bash", { command }, "auto-apply", scope);
      return d.allow ? "" : d.reason;
    };
    expect(reason("echo rm -rf /")).toContain("radice o sulla home");
    expect(reason("echo rm -rf x")).toContain("ricorsivo o forzato");
    expect(reason("[[ -n $(rm --recursive ~/Projects) ]]")).toContain("non si risolve");
  });
});
