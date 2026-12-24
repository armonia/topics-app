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
import { bracketForms } from "../../../tests/helpers/bracket-forms";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
  ["cd /tmp/topics-regr-absent && rm -rf build", "blocks"],
  ["git rm -r --cached build", "blocks"],
  ["npm rm -rf x", "blocks"],
  ["git rm --cached f", "allows"],
  ["npm rm -g p", "allows"],
  ["rm notes.txt", "allows"],
  ["ls -la && rm -rf /tmp/build-x", "allows"],
  // Third security review of card 53912e8f: each one ran rm in the project with the
  // previous proof, which took any command but rm as neutral and followed cd as text.
  ["cd /tmp && builtin cd /home/x/project && rm -rf node_modules", "blocks"],
  ["cd /tmp && command cd /home/x/project && rm -rf node_modules", "blocks"],
  ["cd /tmp && eval cd /home/x/project && rm -rf node_modules", "blocks"],
  ["export CDPATH=/home/x && cd /tmp && cd project && rm -rf node_modules", "blocks"],
  ["declare -x CDPATH=/home/x && cd /tmp && cd project && rm -rf node_modules", "blocks"],
  ["shopt -s cdable_vars && PP=/home/x/project && cd /tmp && cd PP && rm -rf node_modules", "blocks"],
  ["cd -P /tmp/link/.. && rm -rf project", "blocks"],
  ["set -P && cd /tmp/link/.. && rm -rf project", "blocks"],
  ["ln -s /home/x/project /tmp/l2 && cd /tmp/l2 && rm -rf node_modules", "blocks"],
  ["git rm -r --forc src", "blocks"],
  ["git rm -r -n --forc src", "blocks"],
];

/** Forms the pre-parser guard refused and the parser proves safe. Each one is a deliberate widening. */
const SAFE_EXCEPTIONS = new Set([
  // `git rm --cached` drops index entries only, never a file on disk.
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
  ["cd <tmp> || true && rm -rf build", "blocks"],
  ["cd <tmp> && true; rm -rf build", "blocks"],
  ["cd <tmp> && echo $(ls) && rm -rf build", "blocks"],
  ["cd <tmp> && rm -rf ../build", "blocks"],
  ["cd <tmp> && rm -rf {a,b}", "allows"],
  ["cd <tmp> && rm -rf build", "allows"],
  ["cd /tmp/topics-regr-absent && rm -rf build", "blocks"],
  ["cd <tmp>/link && rm -rf build", "blocks"],
  ["cd <tmp>/../tmp && rm -rf build", "blocks"],
  ["cd <tmp> && rm -rf build && ls", "allows"],
  ["cd <tmp> && rm -rf build | cat", "blocks"],
  ["echo | cd /usr && rm -rf build", "blocks"],
  ["cd -- <tmp> && rm -rf build", "blocks"],
  ["cd <tmp> && ./rm -rf build", "blocks"],
  ["cd <tmp> && /bin/rm -rf build", "allows"],
  ["cd <tmp> && git rm -r --cached 'a'", "allows"],
  ["git rm -r a", "blocks"],
  ["git rm -rq --cached a", "blocks"],
  ["cd && rm -rf build", "blocks"],
  ["FOO=1 git rm -r x", "blocks"],
  ["git rm -r \"$(ls)\"", "blocks"],
  ["git rm -r --cached \"$x\"", "blocks"],
  ["git rm -r ${x:-a}", "blocks"],
  ["git rm -r --cached ${x}", "blocks"],
  ["git rm -r --cached x > /tmp/log", "allows"],
  ["git rm -r x > $(f)", "blocks"],
  ["git rm -r x; echo rm", "blocks"],
  ["ls && git rm -r --cached x", "allows"],
  ["git status && git rm -r --cached x", "blocks"],
  ["git rm --cached -q -- x; ls", "allows"],
  ["$G rm -r x", "blocks"],
  ["if true; then git rm -r x; fi", "blocks"],
  ["npm rm -rf x", "blocks"],
  ["npm uninstall --save-dev @scope/p", "allows"],
  ["npm rm ../p && rm -rf x", "blocks"],
  ["git log -r && rm -rf x", "blocks"],
  ["git rm -r --cached x <<< rm", "allows"],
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
  // `<tmp>`: a real temp folder, since the proof follows a cd only into a folder that exists.
  // Its `link` points outside every temp root.
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "topics-regr-")));
  symlinkSync("/usr", join(tmp, "link"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  for (const [row, expected] of SPLIT) {
    const command = row.replaceAll("<tmp>", tmp);
    test(`${expected}: ${JSON.stringify(row)}`, () => {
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
    // Code inside `[[ ]]` is judged as it would be on its own line.
    expect(reason("[[ -n $(rm --recursive ~/Projects) ]]")).toContain("ricorsivo o forzato");
    expect(reason("[[ -n $(echo rm) ]]")).toContain("non si risolve");
  });
});

describe("command word that is not a literal (card 62c7550d finding)", () => {
  const SCOPE = { tempDir: "/tmp/topics-turn-opaque", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created
  const refused = (command: string) =>
    decide("bash", { command }, "auto-apply").allow === false && decide("bash", { command }, "auto-apply", SCOPE).allow === false;
  const admitted = (command: string) => decide("bash", { command }, "auto-apply", SCOPE).allow === true;

  const OPAQUE = [
    "$(printf cm0=|base64 -d) -rf /etc",
    "`echo rm` -rf /etc",
    "$X -rf /etc",
  ];
  for (const prefix of ["", "ssh host "]) {
    for (const cmd of OPAQUE) {
      test(`refused with no deletable folders: ${prefix}${cmd}`, () => {
        expect(refused(prefix + cmd)).toBe(true);
      });
    }
  }

  // The class: the opaque command word sits behind a launcher, a string of code or an ssh remote.
  const BEHIND = [
    "env $X -rf /etc",
    'sudo -u "$U" $X -rf /etc',
    'nice -n 5 $X -rf /etc',
    'timeout 5 $X -rf /etc',
    'env FOO=1 $X -rf /etc',
    "env A=1 $X -rf /etc",
    "command $X -rf /etc",
    "sudo $X -rf /etc",
    "nice $X -rf /etc",
    "exec $X -rf /etc",
    "xargs $X -rf",
    "find . -exec $(printf cm0=|base64 -d) -rf {} ;",
    'eval "$X -rf /etc"',
    'bash -c "$X -rf /etc"',
    "ssh host '$X -rf /etc'",
    "ssh -i key -p 22 host $X -rf /etc",
    'ssh "$HOST" $X -rf /etc',
    "ssh host 'cd /etc && $X -rf x'",
  ];
  for (const cmd of BEHIND) {
    test(`refused behind a wrapper: ${cmd}`, () => {
      expect(refused(cmd)).toBe(true);
    });
  }

  // An opaque word alone is not a deletion: nothing destructive in what follows it.
  const HARMLESS = [
    '"$(git rev-parse --show-toplevel)/scripts/x.sh"',
    "${BUN:-bun} test f.test.ts",
    "$EDITOR file",
    '"$PY" script.py',
    "$PWD/scripts/a.sh",
    'ssh "$HOST" uptime',
    'ssh -i "$KEY" host uptime',
    "ssh host uptime",
    "env $X --version",
    'eval "$X --version"',
    'bash -c "$X test f.test.ts"',
    'find "$DIR" -print',
    'timeout "$T" grep -rn foo .',
    'sudo -u "$U" ls -R',
    'nice -n "$N" cp -r a b',
    'env FOO="$BAR" make -f Makefile',
    'xargs -n "$N" grep -rf pats',
    'watch -n "$S" ls -R',
  ];
  for (const cmd of HARMLESS) {
    test(`admitted: ${cmd}`, () => {
      expect(admitted(cmd)).toBe(true);
    });
  }
  test("a literal target inside the working folder is no evidence", () => {
    expect(admitted("$X ./build/out.txt")).toBe(true);
  });
  test("a literal target outside the working folder is", () => {
    expect(refused("$X /etc/passwd")).toBe(true);
    expect(refused("$X ../other")).toBe(true);
  });
});

/**
 * Code in a substitution inside arithmetic, `[[ ]]`, `let`, an index, a slice or a
 * replacement runs before bash evaluates them. It gets the verdict and the message
 * it gets written on its own; what the parser reads as text there is refused.
 */
describe("code inside arithmetic and [[ ]] is judged as code", () => {
  const SCOPE = { tempDir: "/tmp/topics-turn-arith", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created
  const verdict = (command: string) => {
    const d = decide("bash", { command }, "auto-apply", SCOPE);
    return d.allow ? null : d.reason;
  };
  const HIDE = "R=r; M=m; $R$M -rf /opt/x";
  const OUTSIDE = verdict(HIDE);
  const HIDDEN = [
    `[[ -n $(${HIDE}) ]]`,
    `x=$(echo $(( $(${HIDE}) )))`,
    `echo $(( $(${HIDE}) + 1 ))`,
    `echo $(( $(( $(${HIDE}) )) * 2 ))`,
    `echo "$(( $(${HIDE}) ))"`,
    `echo $(( \`${HIDE}\` ))`,
    `echo $[ $(${HIDE}) ]`,
    `(( $(${HIDE}) ))`,
    `(( x = $(${HIDE}) )) || true`,
    `[[ $(${HIDE}) == y ]]`,
    `[[ -f x && -n \`${HIDE}\` ]]`,
    `[[ ( -z a || ! -n $(${HIDE}) ) ]]`,
    `[[ x =~ ^$(${HIDE}) ]]`,
    `let "a=$(${HIDE})"`,
    `let a=$(${HIDE})+1`,
    `for ((i=$(${HIDE}); i<1; i++)); do :; done`,
    `echo \${a[$(${HIDE})]}`,
    `echo \${#a[$(${HIDE})]}`,
    `echo \${x:$(${HIDE})}`,
    `echo \${x:0:$(${HIDE})}`,
    `echo \${x/a/$(${HIDE})}`,
    `a[$(${HIDE})]=1`,
    `echo $(( \${x:-$(${HIDE})} ))`,
  ];

  test("the payload alone is refused as an opaque command", () => {
    expect(OUTSIDE).toContain("comando dal nome non letterale");
  });
  for (const cmd of HIDDEN) {
    test(`refused as outside: ${cmd}`, () => {
      expect(verdict(cmd)).toBe(OUTSIDE);
    });
  }

  test("an rm inside them gets the rm verdict it gets outside", () => {
    expect(verdict("[[ -n $(rm -rf /opt/x) ]]")).toBe(verdict("rm -rf /opt/x"));
    expect(verdict("echo $(( $(rm -rf /) ))")).toBe(verdict("rm -rf /"));
  });

  test("a single-quoted substitution where quotes do not quote is refused as unreadable", () => {
    expect(verdict(`echo $(( '$(${HIDE})' ))`)).toContain("non si riesce ad analizzare");
    expect(verdict(`echo "\${x:-'$(${HIDE})'}"`)).toContain("non si riesce ad analizzare");
    // Unquoted, the single quotes do quote: that is text, as written.
    expect(verdict(`echo \${x:-'$(${HIDE})'}`)).toBeNull();
  });

  const HARMLESS = [
    "[[ -f x ]]",
    "echo $((1+2))",
    "[[ $(git rev-parse HEAD) == abc ]]",
    "i=$((i+1))",
    "[[ -n $(ls) ]]",
    "(( i++ ))",
    "let i=i+1",
    "for ((i=0; i<3; i++)); do echo $i; done",
    "[[ -d dist && $(( $(ls dist | wc -l) )) -gt 0 ]]",
    "echo ${x:0:3} ${a[$((i+1))]} ${x/a/b}",
    "echo \"it's $(date)\"",
    "a[i+1]=2",
  ];
  for (const cmd of HARMLESS) {
    test(`admitted: ${cmd}`, () => {
      expect(verdict(cmd)).toBeNull();
    });
  }

  const brackets = bracketForms(HIDE, HIDE.replace("$R$M", "rm"));
  test.each(brackets.refused)("a lone [ hides nothing, and nothing else passes for it: %s", (cmd) => { expect(verdict(cmd)).not.toBeNull(); });
  test.each(brackets.allowed)("a lone [ is test: %s", (cmd) => { expect(verdict(cmd)).toBeNull(); });
});

/**
 * The elements of an array assignment are expanded when it runs, written before a
 * command or handed to `declare`, `local`, `export` and the like: the code in them
 * gets the verdict and the message it gets on its own line.
 */
describe("code inside an array assignment is judged as code", () => {
  const SCOPE = { tempDir: "/tmp/topics-turn-array", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created
  const verdict = (command: string) => {
    const d = decide("bash", { command }, "auto-apply", SCOPE);
    return d.allow ? null : d.reason;
  };
  const HIDE = "R=r; M=m; $R$M -rf /opt/x";
  const OUTSIDE = verdict(HIDE);
  const HIDDEN = [
    `x=($(${HIDE}))`,
    `x+=($(${HIDE}))`,
    `x=(a "$(${HIDE})" b)`,
    `x=(\`${HIDE}\`)`,
    `x=(<(${HIDE}))`,
    `x=([0]=$(${HIDE}))`,
    `x=(\n  a\n  $(${HIDE})\n)`,
    `x=(a b) y=($(${HIDE})) echo hi`,
    `declare -a x=($(${HIDE}))`,
    `local x=($(${HIDE}))`,
    `export x=($(${HIDE}))`,
    `typeset -a x=(\`${HIDE}\`)`,
    `readonly x+=(<(${HIDE}))`,
    `f() { local -a x=(a $(${HIDE})); }`,
    `echo $(declare x=($(${HIDE})))`,
  ];

  test("the payload alone is refused as an opaque command", () => {
    expect(OUTSIDE).toContain("comando dal nome non letterale");
  });
  for (const cmd of HIDDEN) {
    test(`refused as outside: ${JSON.stringify(cmd)}`, () => {
      expect(verdict(cmd)).toBe(OUTSIDE);
    });
  }

  test("an rm in an element gets the rm verdict it gets outside", () => {
    expect(verdict("x=($(rm -rf /opt/x))")).toBe(verdict("rm -rf /opt/x"));
    expect(verdict("declare -a x=($(rm -rf /))")).toBe(verdict("rm -rf /"));
  });

  test("arrays nested past four levels are refused as unreadable", () => {
    const nested = (n: number, payload: string) => "declare x=($(".repeat(n) + payload + "))".repeat(n);
    expect(verdict(nested(4, HIDE))).toBe(OUTSIDE);
    expect(verdict(nested(4, "echo hi"))).toBeNull();
    expect(verdict(nested(5, "echo hi"))).toContain("non si riesce ad analizzare");
  });

  const HARMLESS = [
    "x=($(ls))",
    "files=(*.ts)",
    "arr=(a b c)",
    "arr+=(d)",
    "declare -a arr=(a b c)",
    "local -a files=($(git ls-files '*.ts'))",
    // A comment in the list is no element: nothing in it runs.
    "x=(\n  one # see $(R=r; M=m; $R$M -rf /opt/x)\n  two\n)",
    "export PATH=$PATH:/x",
  ];
  for (const cmd of HARMLESS) {
    test(`admitted: ${JSON.stringify(cmd)}`, () => {
      expect(verdict(cmd)).toBeNull();
    });
  }
});

/**
 * Text bash reads again as an arithmetic index or an array list runs the
 * substitution in it, quoted or not: `let 'a[$(cmd)]=1'`, `declare -a 'x=($(cmd))'`.
 * The guard does not evaluate it: such text there is refused as unreadable. And an
 * array written inside `$(( ))` or `(( ))` is a subshell to bash: its code is judged.
 */
describe("text bash evaluates again is refused, code in it is judged", () => {
  const SCOPE = { tempDir: "/tmp/topics-turn-evaluated", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created
  const verdict = (command: string) => {
    const d = decide("bash", { command }, "auto-apply", SCOPE);
    return d.allow ? null : d.reason;
  };
  const HIDE = "R=r; M=m; $R$M -rf /opt/x";
  const OUTSIDE = verdict(HIDE);

  const SUBSHELLS = [
    `echo $((x=( $(${HIDE}) )))`,
    `echo $((x+=( $(${HIDE}) )))`,
    `(( x=( $(${HIDE}) ) ))`,
    `echo $((declare -a x=( $(${HIDE}) )))`,
    `echo $((x=( \`${HIDE}\` )))`,
    `cd /tmp && echo $((x=( $(${HIDE}) )))`,
    `echo $((x=($(${HIDE}))))`,
  ];
  for (const cmd of SUBSHELLS) {
    test(`an array in arithmetic is judged as code: ${cmd}`, () => {
      expect(verdict(cmd)).toBe(OUTSIDE);
    });
  }

  const EVALUATED = [
    `let 'a[$(${HIDE})]=1'`,
    `let "a[\\$(${HIDE})]=1"`,
    `let $'a[\\x24(${HIDE})]=1'`,
    `[[ 'a[$(${HIDE})]' -eq 0 ]]`,
    `[[ 0 -lt "a[\\$(${HIDE})]" ]]`,
    `[[ -v 'a[$(${HIDE})]' ]]`,
    `declare -a 'x=($(${HIDE}))'`,
    `declare -a x='($(${HIDE}))'`,
    `typeset -a 'x=($(${HIDE}))'`,
    `f() { local -a 'x=($(${HIDE}))'; }`,
    `readonly -a 'x=($(${HIDE}))'`,
    `declare 'a[$(${HIDE})]=1'`,
    `declare -i x='a[$(${HIDE})]'`,
    `unset 'a[$(${HIDE})]'`,
    `read 'a[$(${HIDE})]' <<< x`,
    `printf -v 'a[$(${HIDE})]' x`,
    `builtin let 'a[$(${HIDE})]=1'`,
    `x=( ['$(${HIDE})']=1 )`,
    `declare -a x=( ['$(${HIDE})']=1 )`,
    `a['$(${HIDE})']=1`,
    `a[$'\\x24(${HIDE})']=1`,
    `(( 'a[$(${HIDE})]' ))`,
    `echo $(( "a[\\$(${HIDE})]" ))`,
    `echo \${a['$(${HIDE})']}`,
    `echo $(let 'a[$(${HIDE})]=1')`,
    `echo $(( $(unset 'a[$(${HIDE})]') ))`,
    `[[ -n $(read 'a[$(${HIDE})]' <<< x) ]]`,
  ];
  for (const cmd of EVALUATED) {
    test(`refused as unreadable: ${cmd}`, () => {
      expect(verdict(cmd)).toContain("non si riesce ad analizzare");
    });
  }

  const HARMLESS = [
    "let i++",
    "let 'i=i+1'",
    "[[ $a -eq 0 ]]",
    "[[ 'a[$(x)]' == y ]]",
    "declare -a x=(a b)",
    "unset 'a[0]'",
    "read -r line",
    "printf -v x '%s' \"$(date)\"",
    "printf '%s\\n' '$(not run)'",
    "declare -i n=5",
    "export PS1='$(git branch)'",
    "x=( '$(not run)' )",
    "local -a files=($(git ls-files '*.ts'))",
  ];
  for (const cmd of HARMLESS) {
    test(`admitted: ${cmd}`, () => {
      expect(verdict(cmd)).toBeNull();
    });
  }
});

/**
 * `1<(cmd)`, `{fd}<(cmd)`, `"1"<(cmd)`: the parser keeps a process substitution
 * stuck to a number, a `{name}` or quotes as plain text, and bash runs it. It gets
 * the verdict and the message it gets standing alone, as on the Rust host.
 */
describe("a process substitution stuck to a word is judged as code", () => {
  const SCOPE = { tempDir: "/tmp/topics-turn-stuck", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created
  const verdict = (command: string) => {
    const d = decide("bash", { command }, "auto-apply", SCOPE);
    return d.allow ? null : d.reason;
  };
  const HIDE = "R=r; M=m; $R$M -rf /opt/x";
  const OUTSIDE = verdict(HIDE);
  const STUCK = [
    `echo 1<(${HIDE})`,
    `echo 12>(${HIDE})`,
    `cat 0<(${HIDE})`,
    `echo {fd}<(${HIDE})`,
    `echo "1"<(${HIDE})`,
    `echo '1'<(${HIDE})`,
    `echo 1<(echo hi) 2<(${HIDE})`,
    `echo $(echo 1<(${HIDE}))`,
    `[[ -n 1<(${HIDE}) ]]`,
  ];
  for (const cmd of STUCK) {
    test(`refused as outside: ${cmd}`, () => {
      expect(verdict(cmd)).toBe(OUTSIDE);
    });
  }
  test("an rm in it gets the rm verdict it gets outside", () => {
    expect(verdict("echo 1<(rm -rf /opt/x)")).toBe(verdict("rm -rf /opt/x"));
  });
  const HARMLESS = ["echo 1<(ls)", "diff 1<(sort a) 2<(sort b)", "echo '1<(x)'", "echo \"a<(b)\"", "echo a\\<\\(b\\)"];
  for (const cmd of HARMLESS) {
    test(`admitted: ${cmd}`, () => {
      expect(verdict(cmd)).toBeNull();
    });
  }
});

// unbash 4.0.10 reads the body of `(( … ))` from after the redirect that follows it, and misses the rm inside.
// Found on 2026-12-24 by comparing this guard with its Rust translation.
describe("a deletion inside (( … )) followed by a redirect", () => {
  const RM = "$(r''m -rf ~/Projects)";
  for (const command of [
    `(( ${RM} )) >/dev/null`,
    `(( ${RM} )) 2>&1 | cat`,
    `! (( ${RM} )) >f`,
    `if (( ${RM} )) >f; then :; fi`,
    `(( 1 )) >f && (( ${RM} )) >g`,
    "(( `r''m -rf ~/Projects` )) >f",
    `(( ${RM} )) >f\n(( 1 ))`,
    `(( ${RM} )) >f; (( 1 ))`,
    `(( ${RM} )) >f && (( 1 ))`,
    `echo $( (( ${RM} )) >f )`,
    `{ (( ${RM} )) >f; }`,
    `f() { (( ${RM} )) >f; }; f`,
  ]) {
    test(command, () => expect(allowed(command)).toBe(false));
  }
  test("plain arithmetic with a redirect still runs", () => {
    expect(allowed("(( 1 + 1 )) >/dev/null")).toBe(true);
  });
});

/**
 * The guard reads more of the shell grammar: what a heredoc body, a `case`
 * pattern and the redirects of a function expand, and the text a shell reads
 * from its stdin. For each, a command that is refused and a plain one that runs.
 */
describe("shell grammar, words", () => {
  const RUN = "$(r''m -rf ~/Projects)";
  const REFUSED = [
    `cat <<EOF\n${RUN}\nEOF`,
    `cat <<-EOF\n\t"${RUN}"\n\tEOF`,
    `cat <<EOF\n\${x:-${RUN}}\nEOF`,
    `{ cat; } <<EOF\n${RUN}\nEOF`,
    `case x in ${RUN}) :;; esac`,
    `case x in a|"${RUN}") :;; esac`,
    `case ${RUN} in a) :;; esac`,
    `f() { ls; } >${RUN}`,
    `f() { cat; } <<EOF\n${RUN}\nEOF`,
    `coproc { cat; } >${RUN}`,
  ];
  for (const [i, command] of REFUSED.entries()) test(`refused, form ${i + 1}`, () => expect(allowed(command)).toBe(false));

  const ADMITTED = [
    "cat <<EOF\n$(date) `uname` ${x:0:3} and the word rm\nEOF",
    `cat <<'EOF'\n$(r''m x)\nEOF`,
    "cat <<EOF\n\\$(not run)\nEOF",
    "{ cat; } <<EOF\n$(date)\nEOF",
    "case x in $(uname)) ls;; a*|?b) pwd;; esac",
    "f() { ls; } >$(mktemp)",
    "f() { cat; } <<EOF\n$(date)\nEOF",
  ];
  for (const [i, command] of ADMITTED.entries()) test(`admitted, form ${i + 1}`, () => expect(allowed(command)).toBe(true));
});

describe("shell grammar, input", () => {
  const TEXT = "r''m -rf ~/Projects";
  const REFUSED = [
    `{ bash; } <<EOF\n${TEXT}\nEOF`,
    `( sh ) <<'EOF'\n${TEXT}\nEOF`,
    `( bash -s arg ) <<< "${TEXT}"`,
    `if :; then bash; fi <<EOF\n${TEXT}\nEOF`,
    `f() { bash; } <<EOF\n${TEXT}\nEOF`,
    `sudo bash <<EOF\n${TEXT}\nEOF`,
    `ssh host 'bash -s' <<EOF\n${TEXT}\nEOF`,
    `ssh host <<EOF\n${TEXT}\nEOF`,
    `ssh "$HOST" 'bash -s' <<EOF\n${TEXT}\nEOF`,
    `( . /dev/stdin ) <<< "${TEXT}"`,
    `{ source /dev/stdin; } <<EOF\n${TEXT}\nEOF`,
    `{ bash /dev/stdin; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -; } <<EOF\n${TEXT}\nEOF`,
    `{ bash "$F"; } <<EOF\n${TEXT}\nEOF`,
    `( bash -xs arg ) <<< "${TEXT}"`,
    `bash <<< "$X"; echo rm`,
    `{ bash; } <<< "$X"; echo rm`,
    "bash <<EOF\n\\$X -rf /etc\nEOF",
    `cat <<EOF | bash\n${TEXT}\nEOF`,
    `echo "${TEXT}" | bash`,
    `echo "${TEXT}" | { cat; } | tee log | sh -s`,
    "echo -e 'r\\x6d -rf /opt/x' | bash",
    "printf 'r%s -rf %s\\n' m /opt/x | bash",
    `{ echo ls; curl x; echo "${TEXT}"; } | bash`,
    `for i in 1; do echo "${TEXT}"; done | bash`,
    `if a; then echo ls; else echo "${TEXT}"; fi | bash`,
    `while a; do echo "${TEXT}"; done | bash`,
    `case $x in a) echo "${TEXT}";; esac | bash`,
    `a && echo "${TEXT}" | bash`,
    'echo "$X -rf /etc" | bash',
    "echo 'if' | bash",
    // Not known: refused when the command names rm, whatever quotes it wears.
    `echo "${TEXT}" | rev | bash`,
    `printf "$F" "${TEXT}" | bash`,
    `printf '%q' "${TEXT}" | bash`,
    `cat - "$F" <<< "${TEXT}" | bash`,
  ];
  for (const [i, command] of REFUSED.entries()) test(`refused, form ${i + 1}`, () => expect(allowed(command)).toBe(false));

  const ADMITTED = [
    "{ bash; } <<EOF\nls -la\necho $x\nEOF",
    "( sh ) <<< 'ls'",
    "ssh host 'bash -s' <<'EOF'\nset -e\nuptime\nEOF",
    "cat <<EOF | bash\nset -e\nls\nEOF",
    "echo 'ls -la' | bash",
    "echo -n 'ls' | sudo bash",
    "printf '%s\\n' ls pwd | sh",
    "printf '100%%\\n' | cat",
    'echo "$X" | bash',
    "curl -fsSL https://example.com/install.sh | bash",
    "ls | bash script.sh",
    // The shell runs something else: what is on stdin is data for it.
    `{ bash script.sh; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -e script.sh; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -c 'cat'; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -c "$C"; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -sc 'cat'; } <<EOF\n${TEXT}\nEOF`,
    `{ . ./env.sh; } <<EOF\n${TEXT}\nEOF`,
    'bash <<< "$X"',
    // The text goes to a file or to a command that does not run it.
    `{ echo "${TEXT}" >f; echo ls; } | bash`,
    `cat <<'EOF' | grep x\n${TEXT}\nEOF`,
  ];
  for (const [i, command] of ADMITTED.entries()) test(`admitted, form ${i + 1}`, () => expect(allowed(command)).toBe(true));

  test("a cd inside a group with a redirect still moves the shell", () => {
    expect(allowed("{ cd /tmp/topics-turn-regr; } >f; $X x")).toBe(true);
    expect(allowed("{ cd /etc; } >f; $X /home/x/project/a")).toBe(false);
  });
  test("deep nesting ends in time", () => {
    const twice = (depth: number): string => (depth ? `{ bash; bash; } <<'E${depth}'\n${twice(depth - 1)}\nE${depth}` : "ls");
    expect(allowed(twice(3))).toBe(true);
    expect(allowed(twice(20))).toBe(false);
  });
});

describe("shell grammar, arithmetic", () => {
  const RUN = "$(r''m -rf ~/Projects)";
  for (const [i, command] of [`! (( ${RUN} + "((" )) >f`, `coproc (( ${RUN} )) >f`, `f() (( ${RUN} )) >f`, `echo \`(( ${RUN} )) >f\``, `(( ${RUN} )) <<EOF\nx\nEOF`, `echo $( (( ${RUN} )) >f (( 1 )) )`, `(( 1 )); (( ${RUN} )) >f`].entries()) {
    test(`refused, form ${i + 1}`, () => expect(allowed(command)).toBe(false));
  }
  for (const [i, command] of ["(( a > $x )) 2>/dev/null", "echo $y; (( $x > 1 )) >f && echo $z", "! (( ${#a} )) >f", "(( $(date +%s) > 1 )) 2>&1 >f; (( 2 ))", "echo `(( $x )) >f`", "echo hello world; echo `(( $x )) >f`", "(( 1 )); (( $x )) >f", "f() (( $a )) >f"].entries()) {
    test(`admitted, form ${i + 1}`, () => expect(allowed(command)).toBe(true));
  }
});
