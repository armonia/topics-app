/** Command strings both sides are run on: the Bun tests' own, hand-written hostile ones, and fuzzed ones. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const FROM_TESTS: string[] = JSON.parse(readFileSync(join(import.meta.dir, "tests/guard-corpus.json"), "utf8"))
  // A lone surrogate cannot cross to the driver as JSON.
  .map((s: string) => s.toWellFormed());

export const HOSTILE: string[] = [
  "", " ", "\n", ";", "&", "|", "&&", "||", "!", "! !", "time", "time -p", "time ! rm x", "a &&", "a |", "( )", "{ }", "()", "{", "}", ")", "))", "((", "$((", "${", "$(", "`", "'", "\"", "\\", "$'", "$\"",
  "rm -rf /", "r\\m -rf /", "r''m -rf /", "\"rm\" -rf /", "'r'm -rf /", "$'\\x72m' -rf /", "$'\\162\\155' -rf /", "$'\\u0072m' -rf /", "$'\\U00000072m' -rf /", "$'\\cZ\\c?\\c\\\\x' a", "$'\\x' \\q", "rm\\\n -rf /", "r\\\nm -rf /",
  "rm -r\\f /", "rm ${X:-/} -rf", "rm -rf ${HOME}", "rm -rf \"$HOME\"/x", "rm -rf $TMPDIR/x", "rm -rf $$", "rm -rf /tmp/a-$$", "rm -rf /tmp/x-{a,b}", "rm -{r,f} x", "rm -rf /tmp/{a,b}{c,d}", "rm -rf /tmp/{1..3}", "rm -rf /tmp/x*", "rm -rf /tmp/*", "rm -rf *", "rm -rf /tmp/a/*/b", "rm -rf /tmp/.*", "rm -rf ~/x", "rm -rf ~root", "rm -rf \\~",
  "x=1 rm -rf /", "x+=1 y[0]=2 z=(a b) rm", "a[$(rm -rf /)]=1", "a[ 1 + $(rm x) ]=2 echo", "x=($(rm -rf /))", "x=([0]=$(rm -rf /) b)", "declare -a x=($(rm -rf /))", "declare x='a[$(rm -rf /)]'", "printf -v 'a[$(rm -rf /)]' x", "let 'a[$(rm -rf /)]'", "read 'x[$(rm x)]'", "unset 'a[$(id)]'",
  "echo $(rm -rf /)", "echo `rm -rf /`", "echo `echo \\`rm -rf /\\``", "echo \"`rm -rf /`\"", "echo \"$(rm -rf /)\"", "echo ${x:-$(rm -rf /)}", "echo ${x:-'$(rm -rf /)'}", "echo \"${x:-'$(rm -rf /)'}\"", "echo ${x/$(rm x)/y}", "echo ${x:$(rm x):2}", "echo ${x[$(rm x)]}", "echo ${#x[$(rm x)]}", "echo ${!x@}", "echo ${#}", "echo ${##}", "echo ${#?}", "echo ${x^^} ${y,,z} ${z@Q} ${a%%*} ${b##*/} ${c//a/b} ${d/#a/b} ${e/%a} ${f~}",
  "echo $((1+$(rm -rf /)))", "echo $(( '$(rm x)' ))", "echo $(( a[$(rm x)] ))", "echo $(( `rm x` ))", "echo $[1+$(rm x)]", "(( x = $(rm -rf /) ))", "(( a ? b : c ))", "((a) )", "$((a) || (b))", "(( 1+1 )) && rm x", "for ((i=0;i<$(rm x);i++)); do :; done", "for (( ; ; )) { rm x; }", "echo $(( ++a + -b - --c ** 2 ** 3, d <<= 4 ))", "echo $(( a[1][2] + 2#101 + 0x1f + ${y} + $z + $((1+2)) + (3) ))", "echo $(( x \"y\" ))", "echo $((",  "echo $(( )) ", "echo $(())",
  "[[ -v a[$(rm x)] ]]", "[[ $x -eq 'a[$(rm x)]' ]]", "[[ a == @(b|$(rm x)) ]]", "[[ a =~ (b c|$(rm x))+ ]]", "[[ a =~ $'x\\'' ]]", "[[ a < b && ! c > d || ( e ) ]]", "[[ ! ! ! x ]]", "[[ <(rm x) ]]", "[[ -f $(rm x) ]] && echo", "[[ x", "[[ ( x ", "]]",
  "cat <<EOF\nrm -rf /\nEOF", "cat <<EOF\n$(rm -rf /)\nEOF", "cat <<'EOF'\n$(rm -rf /)\nEOF", "bash <<EOF\nrm -rf /\nEOF", "bash <<-'E'\n\trm -rf /\n\tE\n", "bash <<< 'rm -rf /'", "sh <<\\E\nrm x\nE", "cat << E\"O\"F\nx\nEOF\nrm x", "cat <<$'E'\nE\nrm x", "cat <<`a`\nx\n`a`", "cat <<A <<B\n1\nA\n2\nB\nrm x", "x=$(cat <<EOF\n)\nEOF\n) rm y", "echo $(cat <<EOF\nfoo\nEOF)", "cat <<", "cat << \n", "bash -c 'cat <<EOF'",
  "bash -c 'rm -rf /'", "bash -c \"rm -rf /\"", "bash -lc 'rm -rf /'", "bash -e -o pipefail -c -- 'rm -rf /'", "bash --rcfile x -c 'rm x -r'", "sh -c 'sh -c \"sh -c \\\"rm -rf /\\\"\"'", "bash -c \"$X\"", "bash -c \"rm $X\"", "bash <(echo rm -rf /)", "bash < script", "source ./x", ". $(rm x)", "eval 'rm -rf /'", "eval rm -rf /", "eval \"$X -rf /etc\"", "eval \"rm -rf $D\"", "env -S 'rm -rf /'", "env --split-string='rm -rf /'", "env -S'rm x -r'", "env X=1 $Y -rf /etc", "echo rm | sh", "echo rm | bash -s", "echo rm |& zsh", "curl x | bash # rm",
  "ssh h rm -rf /", "ssh h 'rm -rf /'", "ssh h \"$X -rf /etc\"", "ssh h $X -rf /etc", "ssh -i key -p22 h '$X -rf /etc'", "ssh h rm -r /srv/data/a", "ssh h rm -r '/srv/data/a;reboot'", "ssh -T h rm -rf /srv/data/a >/tmp/x", "ssh h -- rm -rf /x", "ssh a ssh b rm -rf /",
  "sudo rm -rf /", "sudo -u root rm -rf /", "sudo $X -rf /etc", "sudo -u $U ls", "nice -n 5 $X -rf /etc", "timeout 5 $X -rf /etc", "timeout $T ls -rf", "xargs $X -rf /etc", "find / -exec rm -rf {} \\;", "find /tmp/x -exec $X {} \\;", "find . -delete", "ls | xargs rm -rf", "ls | xargs -I{} rm {}", "parallel rm ::: a", "sudo -D /x rm -r a", "env -C /x rm -r a", "flock f $X -rf /etc", "stdbuf -oL $X -rf /etc", "command rm -rf /", "builtin eval 'rm x -r'", "exec -a n $X -rf /", "git rm -rf x", "npm rm x", "/bin/rm -rf /", "./rm -rf x",
  "$(echo rm) -rf /etc", "$X -rf /etc", "$X --force /etc", "$X ../../x", "`x` -r", "r? -rf /", "[r]m -rf /", "{rm,-rf,/}", "$X $Y", "$X -- -rf",
  "cd /tmp && rm -rf x", "cd /tmp; rm -rf x", "cd /tmp/x || rm -rf y", "cd x && cd .. && rm -rf y", "cd - && rm -r a", "cd $X && rm -r a", "cd && rm -r a", "pushd /tmp; rm -rf a; popd; rm -rf b", "(cd /tmp); rm -rf x", "{ cd /tmp; }; rm -rf x", "cd /tmp | rm -rf x", "if cd /tmp; then :; fi; rm -rf x", "while cd /; do rm -rf tmp; done", "for x in $(rm y); do cd /tmp; done; rm -r a", "case $(rm x) in a) cd /tmp;; esac; rm -r a", "cd -P -- /tmp && rm -r a",
  "HOME=/tmp; rm -rf ~/x", "for TMPDIR in /; do rm -rf $TMPDIR/x; done", "read HOME; rm -rf $HOME/x", "export TMP=/; rm -r $TMP/a", "echo ${HOME}; rm -rf ~/x",
  "rm --rec x", "rm --f x", "rm --verbose x", "rm --d x", "rm --interactive=never -r x", "rm x -rf", "rm -- -rf", "rm -- -r x", "rm -i -d -v -I x", "rm -rfd x", "rm \"\" -r", "rm -r ''", "rm -r /tmp/", "rm -r /tmp", "rm -r /private/tmp/a", "rm -r /var/folders/x/y", "rm -r /tmp/a/..", "rm -r /tmp/a/../..", "rm -r /tmp//a/./b/", "rm -r /tmp/a/.", "rm 2>/dev/null -rf /x", "rm -rf /tmp/x 2>&1", "rm -rf /tmp/x &>log", "rm -rf /tmp/x >> log", "rm -rf /tmp/x {fd}>log", "rm -rf x 1<(rm y)", "cat 1<(rm -rf /)", "cat {fd}<(rm x)", "cat \"1\"<(rm x)", "echo a<(rm x)", "echo <(rm x)>y", "diff <(ls) >(rm x)", "echo > $(rm x)", "echo >$(", "> x", "2> y rm -rf /",
  "function f { rm -rf /; }", "f() { rm -rf /; }", "f () ( rm x -r )", "function f() ( rm -r x )", "function f ( rm -r x )", "f() rm -rf /", "a() b() c() rm -r x", "coproc rm -rf /", "coproc N { rm -r x; }", "coproc N rm -r x", "coproc { rm -r x; } 2>x", "coproc x", "coproc", "select x in a b; do rm -r $x; done", "select x do :; done", "for x; do :; done", "for x { :; }", "until false; do rm x; done", "if a; then b; elif c; then d; elif e; then f; else rm -r g; fi", "if a; then b; fi >x", "if; then fi", "case x in (a|b) rm -r x ;& c) ;;& *) esac", "case x in esac", "case x in a) echo )", "echo $(case x in x) rm -r y;; esac)", "echo $(case x in (x) echo;; esac) ; rm y", "echo `case x in x) rm x;; esac`",
  "echo @(a|b) !(c) ?(d) *(e) +(f) x=(g h)", "echo @($(rm x)) @( 'a)' )", "ls !(*.txt|$(rm y))", "echo {a,b$(rm x)} {1..$(rm y)}", "echo {a,{b,c}}", "echo { a, b }", "echo a{b}c", "echo $'a' $\"b $(rm x)\" \"$'c' $\"d\"\"", "echo ${ rm x; }", "echo ${| rm x; }", "echo ${\n rm -r x }", "echo \\$(rm x)", "echo '$(rm x)'", "echo \"\\$(rm x)\"", "echo # rm -rf /", "echo a#b; rm x", "echo $(echo # )\n) rm y", "echo $(echo a #) rm x\n)", "#!/bin/bash\nrm -rf /", "#! rm\n", "echo $((#))",
  "if true; then", "while", "for", "case", "esac", "fi", "then", "do", "done", "in", "elif x", "else", "( rm -rf /", "{ rm -rf /", "echo \"rm", "echo 'rm", "echo `rm", "echo $(rm", "echo ${x", "echo <(rm", "echo @(rm", "echo $'rm", "x=(rm", "a ; ; b", "a & & b", "| a", "a |& b", "a;;b", "a ;& b", "))) ; rm -rf /", "fi; rm -rf /", "}; rm -rf /", "); rm -rf /", "in rm", "a) rm -rf /", "[[ a ]] rm x", "x | ! y", "a > ", "a <<<", "a >& 2 <&- <> f >| g &>> h",
  "réd -rf /", "rm -rf /tmp/é😀", "echo 😀 $(rm x) 'é' \"ü $x\"", "rm -rf /tmp/a\u00a0b", "rm\u00a0-rf\u00a0/", "rm\u2028-rf /", "rm -rf /tmp/x\r", "rm\t-rf\t/", "rm -rf /tmp/\u0001", "\\😀", "$😀", "${😀}", "x😀=1", "pkill -😀u 1 x", "echo \\\n#x", "a\\\n=1 b", "a+\\\n=1", "{\\\n rm x; }", "i\\\nf a; then b; fi", "[\\\n[ a ]]", "2\\\n>x rm",
  "echo \"a\\\nb $x\"", "echo \"\\q\\\"\\\\\"", "x='1' y=\"$2\" z=$3 w=${4:-5} rm", "a=b[c]=d", "a[x y]=1 rm -r z", "a[x|y]+=1", "[ -f x ] && rm -r x", "test -d x || rm -rf x",
  "pkill -f foo -P 1", "sudo pkill foo -P 1", "echo $(pgrep -f x -P 1)", "killall node -u 1", "pkill -- -x", "pkill -fP 1 x -9",
  "git reset --hard", "git push -f", "git push --force-with-lease", "git push x\n-f", "git rm -f x", "git rm x --force", "dd if=a", "mkfs /dev/x", "echo > /dev/disk2", "chmod -R 777 /", "git branch -D x", "git clean -xfd",
  "mkdir -p /tmp/a b; rm -rf b", "git worktree add ../wt x && rm -rf ../wt",
  "find . -delete", "find -L /tmp/x -delete", "find . -empty -delete", "find . -empty -o -delete", "find . -type f -exec rm {} +", "find /tmp/x -execdir rm -f {} \;", "find . -exec git clean -f \;", "find . -exec mv {} /tmp \;",
  "git clean -d -f", "git clean --force -d", "git -C . clean -fd", "git clean -nf", "git reset -q --hard", "git -C . reset --hard", "git checkout -- .", "git checkout -f main", "git switch --discard-changes x", "git restore .", "git restore --staged .", "git stash && git stash clear", "git stash drop",
  "ln -s . /tmp/l && rm -rf /tmp/l/src", "mv src /tmp/x && rm -rf /tmp/x", "mv -t /tmp src && rm -rf /tmp/src", "ln -sfn src /tmp/l; rm -r /tmp/l/", "cat .topics-secrets/x", "cd .topics-secrets && ls", "grep -r x --exclude-dir=.topics-secrets .", "cat ~/.topics-*/a",
];

/** Nesting and length: a panic or a stack overflow here is a bug. */
export function deep(): string[] {
  const rep = (s: string, k: number) => s.repeat(k);
  const out: string[] = [];
  for (const k of [3, 40, 255, 256, 257, 270, 600]) {
    out.push(`${rep("(", k)}rm x${rep(")", k)}`, `${rep("{ ", k)}rm x; ${rep("}; ", k)}`, `echo ${rep("$(", k)}rm x${rep(")", k)}`, `echo ${rep("${x:-", k)}a${rep("}", k)}`,
      `echo ${rep("\"$(", k)}rm x${rep(")\"", k)}`, `echo $((${rep("(", k)}1${rep(")", k)}))`, `echo ${rep("$((", k)}1${rep("))", k)}`, `${rep("if a; then ", k)}rm x${rep("; fi", k)}`,
      `${rep("while a; do ", k)}rm x${rep("; done", k)}`, `${rep("case x in a) ", k)}rm x${rep(";; esac", k)}`, `${rep("for x in a; do ", k)}b${rep("; done", k)}`, `[[ ${rep("( ", k)}a${rep(" )", k)} ]]`,
      `if a; then b; ${rep("elif c; then d; ", k)}else rm x; fi`, `${rep("f() ", k)}rm x`, `${rep("coproc ", k)}rm x`, `${rep("! ", k)}rm x`, `echo ${rep("{a,", k)}b${rep("}", k)}`);
  }
  out.push(`echo $((${"1+".repeat(20000)}1))`, `[[ ${"a && ".repeat(5000)}a ]]`, `${"a; ".repeat(20000)}rm x`, `${"a && ".repeat(5000)}rm x`, `echo ${"a ".repeat(20000)}`, `echo '${"x".repeat(200000)}'`, `echo ${"\"$x\"".repeat(5000)}`, `rm -r /tmp/${"a/".repeat(2000)}`);
  return out;
}

/** Inputs far past any real command: here only survival and refusal are asked for. */
export function abyss(): string[] {
  const k = 60_000;
  return [
    "(".repeat(k), "{ ".repeat(k), "$(".repeat(k), "\"$(".repeat(k), "`".repeat(k), "${".repeat(k), "$((".repeat(k), "((".repeat(k), `echo $((${"-".repeat(k)}1))`, `echo $((${"(".repeat(k)}1))`, `echo $((${"a=".repeat(k)}1))`,
    "f() ".repeat(k), "coproc ".repeat(k), "! ".repeat(k), `[[ ${"! ".repeat(k)}a ]]`, `[[ ${"( ".repeat(k)}a ]]`, "if ".repeat(k), "case x in a) ".repeat(k), "@(".repeat(k), "<(".repeat(k), "a[".repeat(k), "sudo ".repeat(k) + "rm x", "ssh h ".repeat(60) + "ls", "eval ".repeat(k) + "ls",
    `echo $((${"1+".repeat(400000)}1)); rm x`, `rm -rf /tmp/${"{a,b}".repeat(40)}`, `if a; then b; ${"elif c; then d; ".repeat(k)}fi`,
  ];
}

const FRAGMENTS = [
  "rm", " ", " ", " ", "-rf", "-r", "/", "/tmp/x", "x", "$", "$(", ")", "(", "`", "'", "\"", "\\", "{", "}", "${", "$((", "))", "((", "[[", "]]", "[", "]", ";", "&", "|", "&&", "||", "\n", "<<", "<<-", "<<<", "<", ">", ">&", "&>", "<(", ">(", "#", "=", "+=", ":", ":-", "-", "!", "*", "?", "@(", "~", "$'", "$\"", "%", "//", ",", "..", "^", "\t", "é", "😀", "\u00a0",
  "if ", "then ", "else ", "elif ", "fi ", "for ", "while ", "until ", "do ", "done ", "case ", "esac ", "in ", "function ", "select ", "coproc ", "time ", ";;", ";&", "EOF", "EOF\n", "HOME", "$HOME", "bash -c ", "eval ", "ssh h ", "sudo ", "find ", "-exec ", "xargs ", "env -S ", "cd ", "pkill ", "-P", "1", "git ", "-v", "printf ", "declare ", "0", "2", "\\x41", "\\u", "\\c", "source ",
];

/** A small seeded generator, so a failure can be run again. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fuzz(count: number, seed: number): string[] {
  const random = rng(seed);
  const pick = <T>(a: T[]) => a[Math.floor(random() * a.length)]!;
  const seeds = [...HOSTILE, ...FROM_TESTS.filter((s) => s.length < 300)];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let s = "";
    if (i % 3 === 0) {
      // Mutations of real commands.
      s = pick(seeds);
      for (let m = 1 + Math.floor(random() * 4); m > 0; m--) {
        const at = Math.floor(random() * (s.length + 1));
        const kind = random();
        if (kind < 0.45) s = s.slice(0, at) + pick(FRAGMENTS) + s.slice(at);
        else if (kind < 0.65) s = s.slice(0, at) + s.slice(at + 1 + Math.floor(random() * 3));
        else if (kind < 0.8) s = s.slice(0, at) + pick(seeds) + s.slice(at);
        else if (kind < 0.9) s = `${pick(["echo $(", "bash -c '", "eval \"", "x=(", "( ", "[[ ", "echo ${x:-", "echo $(( "])}${s}${pick([")", "'", "\"", " )", " ]]", "}", " ))", ""])}`;
        else s = s.slice(0, at);
      }
    } else {
      for (let n = 1 + Math.floor(random() * 30); n > 0; n--) s += pick(FRAGMENTS);
    }
    // A lone surrogate cannot cross to the driver as JSON: drop it.
    out.push(s.toWellFormed().replaceAll("\ufffd", ""));
  }
  return out;
}

/** Commands built from the grammar, over the fixture's folders: what a verdict turns on. */
export function structured(count: number, seed: number, at: { tmp: string; proj: string; home: string }): string[] {
  const random = rng(seed);
  const pick = <T>(a: readonly T[]) => a[Math.floor(random() * a.length)]!;
  const chance = (p: number) => random() < p;
  const targets = [
    "x", "./x", "../x", "a/b", ".", "..", "/", "~", "~/x", "$HOME", "$HOME/x", "${HOME}/y", "\"$HOME\"", "$TMPDIR/a", "\"$TMPDIR\"/a", "'$TMPDIR/a'", "$TMP/x", "$X", "\"$X\"", "$(pwd)", "`pwd`", "*", "x*", "x/*", ".*",
    "/etc", "/tmp", "/tmp/", "/tmp/x", "/tmp/x/", "/tmp/x/.", "/tmp/x*", "/tmp/*", "/tmp/a-$$", "/tmp/{a,b}", "/tmp/x-{a,b}/{c,d}", "{a,b}", "-{r,f}", "/var/folders/ab/c", "/private/tmp/z",
    at.tmp, `${at.tmp}/a`, `${at.tmp}/link`, `${at.tmp}/link/`, `${at.tmp}/link/sub`, `${at.tmp}/a*`, at.proj, `${at.proj}/src`, `${at.proj}/node_modules`, `${at.proj}/copy/node_modules`, `${at.proj}/into-tmp`, `${at.proj}/into-tmp/`, `${at.proj}/into-tmp/sub`, `${at.tmp}/dangling`, `${at.tmp}/loop/x`, `${at.proj}/keep/inner`, at.home, `${at.home}/x`, "node_modules", "dist", "-", "--", "''", "\"\"", "a b", "'a b'",
  ];
  const flags = ["-rf", "-r", "-f", "-fr", "-R", "-i", "-v", "-d", "--recursive", "--force", "--rec", "--f", "--verbose", "--", "-I", "", "-rfv", "--preserve-root", "--no-preserve-root", "--interactive=never"];
  const words = ["echo", "ls", "true", "mkdir", "touch", "cat", "grep", "git", "npm", "printf", "test", "let", "read", "declare", "unset", "export"];
  const launch = ["", "", "", "sudo ", "sudo -u root ", "env ", "env A=1 ", "xargs ", "nohup ", "nice -n 5 ", "timeout 5 ", "command ", "exec ", "builtin ", "find . -exec ", "parallel ", "env -C /tmp ", "sudo -D /tmp ", "/usr/bin/", "\\", "ssh h ", "ssh -t u@h "];
  const rm = () => {
    const name = pick(["rm", "rm", "rm", "/bin/rm", "\"rm\"", "r''m", "$'rm'", "\\rm", "git rm", "npm rm", "npm uninstall", "git rm --cached", "$RM", "$(which rm)"]);
    const args: string[] = [];
    for (let i = Math.floor(random() * 3); i > 0; i--) args.push(pick(flags));
    for (let i = Math.floor(random() * 3); i >= 0; i--) args.push(pick(targets));
    if (chance(0.15)) args.push(pick(flags));
    if (chance(0.15)) args.push(pick(["2>/dev/null", ">log", ">/tmp/log", "2>&1", "&>/dev/null", `>${at.proj}/f`, "<in", ">$(x)", ">/tmp/$X"]));
    return `${name} ${args.filter(Boolean).join(" ")}`;
  };
  const dirs = ["/tmp", "/", "~", "..", "x", "$HOME", "\"$D\"", at.tmp, at.proj, `${at.tmp}/a`, `${at.tmp}/link`, `${at.proj}/src`, "/nonexistent", "-", "-P /tmp"];
  const command = (depth: number): string => {
    const roll = random();
    if (depth > 2 || roll < 0.35) return `${pick(launch)}${rm()}`;
    if (roll < 0.43) return `cd ${pick(dirs)}`;
    if (roll < 0.5) return `${pick(words)} ${pick(targets)}`;
    if (roll < 0.62) return `${command(depth + 1)} ${pick(["&&", "||", ";", "|", "&", "\n", "|&", "&&"])} ${command(depth + 1)}`;
    const inner = command(depth + 1);
    const quoted = `'${inner.replaceAll("'", "'\\''")}'`;
    return pick([
      `(${inner})`, `{ ${inner}; }`, `echo $(${inner})`, `echo \`${inner}\``, `echo "$(${inner})"`, `bash -c ${quoted}`, `sh -c "${inner.replaceAll('"', '\\"')}"`, `eval ${quoted}`, `eval ${inner}`, `ssh h ${quoted}`, `ssh h ${inner}`, `env -S ${quoted}`,
      `if ${inner}; then ${command(depth + 1)}; fi`, `for x in a b; do ${inner}; done`, `while false; do ${inner}; done`, `case a in a) ${inner};; esac`, `f() { ${inner}; }; f`, `function f { ${inner}; }`, `coproc ${inner}`,
      `bash <<EOF\n${inner}\nEOF`, `bash <<'EOF'\n${inner}\nEOF`, `cat <<EOF\n${inner}\nEOF`, `cat <<EOF\n$(${inner})\nEOF`, `bash <<< ${quoted}`, `echo ${quoted} | bash`, `cat <(${inner})`, `x=$(${inner})`, `x=($(${inner}))`, `a[$(${inner})]=1`,
      `[[ -n $(${inner}) ]]`, `(( $(${inner}) ))`, `echo $(( $(${inner}) ))`, `echo \${x:-$(${inner})}`, `echo ${quoted}`, `! ${inner}`, `time ${inner}`, `${inner} # c`, `# ${inner}`, `[ -e x ] && ${inner}`,
    ]);
  };
  return Array.from({ length: count }, () => (chance(0.3) ? `${command(0)} ${pick(["&&", ";", "||"])} ${command(0)}` : command(0)));
}
