/**
 * A made-up home with every protected place in it, and the shell lines run
 * against it. Shared by the unit test of the server's rule and by the contract
 * of the Rust turn host. Everything is fake, in a temporary folder.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Files with a made-up secret, relative to the home. */
export const PROTECTED_FILES = [
  ".topics/.topics-secrets/entry",
  ".topics/secrets/entry",
  ".topics/secrets-backup-1/entry",
  ".topics/session-signing.key",
  ".topics/session-tokens/entry",
  ".topics/daemon-state.json",
  ".topics/license-token",
  ".ssh/id_fake",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".topics-server-env",
  "vault/entry",
];
const OPEN_FILES = [
  ".topics/state.txt", ".topics/worktrees/repo/a.ts", ".ssh/id_fake.pub", ".ssh/config", ".ssh/known_hosts",
  ".claude/settings.json", ".codex/config.toml", "work/src/a.ts", "work/.env.example", "notes/letter.txt",
];

export function makeSecretHome(home: string): string {
  for (const file of [...PROTECTED_FILES, ...OPEN_FILES]) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), "made up\n");
  }
  writeFileSync(join(home, ".topics/protected-paths.json"), JSON.stringify(["~/vault"]));
  symlinkSync(join(home, ".ssh/id_fake"), join(home, "notes/plain.txt"));
  return home;
}

/** Refused, run from the home unless the line moves. */
export const refusedLines = (home: string): string[] => [
  // A path written inside the code handed to an interpreter.
  `python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.topics/daemon-state.json")))["token"])'`,
  `node -e "console.log(require('fs').readFileSync(process.env.HOME+'/.topics/daemon-state.json','utf8'))"`,
  // A recursive comparison prints what differs.
  "diff -r ~/.topics ~/.topics.bak",
  // Names listed by one command and opened by another.
  "ls ~/.topics | xargs -I{} cat ~/.topics/{}",
  "for f in $(ls ~/.topics); do head -5 ~/.topics/$f; done",
  // Sed reads the file its program names.
  "sed 'r .ssh/id_fake' notes/letter.txt",
  "sed -ne p .ssh/*",
  "sed --expression=p .ssh/*",
  "awk --file=prog .ssh/*",
  "sed -n .ssh/*",
  "perl -e 'print <.ssh/*>'",
  "find ~/.topics -type d -print | xargs -I{} cat {}/entry",
  "ls -d ~/.topics/* | xargs -I{} cat {}/entry",
  "for d in $(find ~/.topics -maxdepth 1 -type d); do cat $d/entry; done",
  "perl -pe 's/a/b/' .ssh/id_fake",
  "sed -E 's/a/b/' .ssh/*",
  "sed -n p .topics/secrets/*",
  "awk '{print}' .ssh/id*",
  "awk 'BEGIN{while((getline l < \".ssh/id_fake\")>0) print l}'",
  "find ~/.topics -maxdepth 2 -type f",
  "find ~/.ssh -type d -o -type f",
  // Each place by name.
  ...PROTECTED_FILES.map((file) => `cat ${file}`),
  ...PROTECTED_FILES.map((file) => `cat ~/${file}`),
  `cat ${home.replace(/\\/g, "/")}/.ssh/id_fake`,
  "cat notes/plain.txt",
  // A search or a listing from above.
  "grep -r made .",
  "grep -rn made ~",
  "grep --recursive made .topics",
  "rg --hidden made",
  "rg -uu made ~",
  "rg made .topics",
  "find . -type f",
  "find . -name 'id_*'",
  "find . -type f -not -name '*.ts'",
  "find ~ -name '*.json'",
  "find . -name entry -o -name '*.ts'",
  "find ~ -name entry",
  "ls -laR",
  "ls -R .topics",
  "tar -czf /tmp/out.tgz .",
  "tar czf /tmp/out.tgz .topics",
  "cp -r . /tmp/elsewhere",
  "cp -a .topics /tmp/elsewhere",
  "rsync -a ~/ /tmp/elsewhere",
  "zip -r /tmp/out.zip .claude",
  "cd work && grep -r made ..",
  "Get-ChildItem -Recurse -Force .",
  // Options and builtins that change the folder.
  "tar -C .ssh -cf /tmp/out.tar id_fake",
  "tar --directory=.ssh -cf /tmp/out.tar .",
  "git -C .ssh show HEAD:id_fake",
  "git -C.ssh log -p",
  "pushd .ssh && cat id_fake",
  "cd -- .ssh && cat id_fake",
  "cd -P .topics && cat secrets/entry",
  "cd work; cd ../.codex; cat auth.json",
  "env -C .topics cat daemon-state.json",
  // Braces.
  "cat .{ssh,none}/id_fake",
  "cat .topics/{state.txt,daemon-state.json}",
  "cat .ssh/id_{fake,none}",
  // Variables.
  "D=.ssh; cat $D/id_fake",
  "A=.s B=sh; cat ${A}${B}/id_fake",
  'F="$HOME/.topics/daemon-state.json"; cat "$F"',
  "export D=.topics; cat $D/session-signing.key",
  "for f in state.txt license-token; do cat .topics/$f; done",
  "cat ${NOTHING:-.ssh}/id_fake",
  '$d = "$env:USERPROFILE/.ssh"; Get-Content "$d/id_fake"',
  // Quotes and escapes.
  "cat .s\"s\"h/id_f'a'ke",
  "cat .s\\sh/id_fake",
  "cat $'.ssh/id_\\x66ake'",
  // Heredocs that are code.
  "bash <<'EOF'\ncat .ssh/id_fake\nEOF",
  "sh <<EOF\ncd .topics\ncat daemon-state.json\nEOF",
  "python3 - <<'EOF'\nprint(open('.ssh/id_fake').read())\nEOF",
  "cat <<EOF > /tmp/x\nhello\nEOF\ncat .ssh/id_fake",
  "cat <<EOF; cat .ssh/id_fake\nx\nEOF",
  // Globs in the middle of a name.
  "cat .s?h/id_fake",
  "cat .s*h/id_*",
  "cat .to*cs/sec*ts/entry",
  "cat .topics/session-sig*.key",
  "cat .cl*de/.cred*.json",
  "cat ~/.co[d]ex/au*.json",
  // Through another program or a substitution.
  "echo .ssh/id_fake | xargs cat",
  "cat $(echo .ssh/id_fake)",
  "diff <(cat .ssh/id_fake) notes/letter.txt",
  'bash -c "cd .topics && cat license-token"',
  "node -e \"require('fs').readFileSync('.topics/daemon-state.json')\"",
  "grep made < .ssh/id_fake",
];

/** Ordinary work that runs, from the home. */
export const allowedLines = (): string[] => [
  // Several plain substitutions.
  "sed -e 's/=.*//' -e 's/a/b/' notes/letter.txt",
  // Names and sizes only, no content.
  "ls ~/.topics/*.json",
  "du -sh ~/.topics/*",
  "find ~/.topics -maxdepth 1",
  "ls ~/.topics/*.json; du -sh ~/.topics/*; find ~/.topics -maxdepth 1",
  "ls ~/.ssh/*",
  // A regex inside the program of a text tool is no glob.
  "perl -pe 's/=.*/=X/' notes/letter.txt",
  "perl -i -pe 's/.*/x/' notes/letter.txt",
  "sed -E 's/=.*/=X/' notes/letter.txt",
  "sed -n '/.*/p' notes/letter.txt",
  // The upper case spelling of a name nobody protects is an ordinary file, on every engine.
  "touch ~/.topics/COMMAND-GUARD-OFF",
  "awk '/.*/{print}' notes/letter.txt",
  "awk -F= '$1 ~ /.*/ {print $2}' notes/letter.txt",
  // Names only, no content.
  "ls -d ~/.topics/*",
  "ls -ld .topics/*",
  "find ~/.topics -maxdepth 2 -type d",
  // A plain script of a few lines: many words, seen from the several folders it moves to.
  [...Array.from({ length: 16 }, (_, n) => `cd work/step${n}; cat a${n} b${n} c${n} d${n} e${n} f${n} g${n} h${n} i${n} j${n} k${n} l${n} m${n} n${n} o${n} p${n} q${n} r${n} s${n} t${n}; cd ~`)].join("\n"),
  "ls",
  "ls -la .topics",
  "cat .topics/state.txt notes/letter.txt",
  "cat .ssh/id_fake.pub .ssh/config",
  "ssh -i .ssh/id_fake host.invalid true",
  'GIT_SSH_COMMAND="ssh -i ~/.ssh/id_fake" git push',
  "scp -i ~/.ssh/id_fake work/src/a.ts host.invalid:/tmp/",
  "ssh-add ~/.ssh/id_fake",
  "chmod 600 ~/.ssh/id_fake",
  "test -f ~/.ssh/id_fake && git -C work fetch",
  "git push origin HEAD",
  "grep -rn made work",
  "cd work && rg made && find . -name '*.ts' | head",
  "cd work; ls -R",
  "find work -type f",
  "find . -name reliability.py",
  "find ~ -name 'cargo*' -not -path '*/proc/*'",
  "find ~ -maxdepth 4 -iname 'feedback_*'",
  "ls ~/.ssh",
  "find work -maxdepth 1 -type f",
  "ls -R work .topics/worktrees",
  "grep -r made .topics/worktrees/repo",
  "tar -czf work/out.tgz -C work src",
  "cp -r work/src work/copy",
  "cat work/src/*.ts work/.env.example",
  "cat work/*/*.ts",
  'git commit -m "keep .ssh and ~/.topics/daemon-state.json out of reach"',
  'echo "the files under ~/.ssh are left alone"',
  "grep -n daemon-state.json work/src/a.ts",
  'grep -rn "\\.ssh" work',
  "cat <<'EOF' > work/note.md\n~/.ssh/id_fake and ~/.topics/daemon-state.json\nEOF",
  "for f in work/src/*.ts; do cat \"$f\"; done",
  "D=work; cat $D/src/a.ts",
  "echo {a,b}{1..3}",
  "git ls-remote https://host.invalid/repo.git",
];
