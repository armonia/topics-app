/** Forms of `git push` read by both engines: the server's guard and the Rust turn host. */
const git = (args: string): string => `git ${args}`;

const FORCED_ARGS = [
  "push --force origin x", "push -f", "push origin x --force", "push --force-with-lease origin x", "push -uf origin x", "push -fu origin x",
  "push origin +x", "push origin +HEAD:main", "push origin '+refs/heads/*'", "push origin :old", "push origin a:b :old",
  "push --mirror", "push --mir backup", "push --delete origin old", "push --del origin old", "push -d origin old", "push --prune origin",
  "-C /elsewhere push --force", "-c user.name=x push -f", "--git-dir /x push --mirror", "--no-pager push origin :old", "-C /x -c a=b push origin +y",
  "push \\\n  --force", "push origin \\\n +x", "'push' '--mirror'", "pu\\sh --mirror",
  "push origin x 2>&1 --force",
];
const WRAPPERS: Array<(line: string) => string> = [
  (l) => l, (l) => `cd /x && ${l}`, (l) => `sudo ${l}`, (l) => `sh -c "${l}"`, (l) => `echo $(${l})`, (l) => `(${l})`,
  (l) => `if true; then ${l}; fi`, (l) => `bash <<E\n${l}\nE`, (l) => `/usr/bin/${l}`, (l) => `X=1 ${l}`, (l) => `ls | xargs ${l}`,
];

export const FORCED_PUSHES: string[] = [...FORCED_ARGS.map(git), ...WRAPPERS.flatMap((wrap) => [wrap(git("push --mirror")), wrap(git("push origin +x"))])];

export const ORDINARY_PUSHES: string[] = [
  "push", "push origin HEAD", "push -u origin x", "push origin a:b", "push --follow-tags", "push --dry-run origin x", "push -n", "push -o ci.skip origin x", "push --progress --porcelain origin x",
  // An `-f` that belongs to the next command of the line.
  "push origin x && tail -f log", "push origin x; rm -f /tmp/topics-push.log", "push origin x | grep -f patterns", "push origin x\ntail -f log",
  "log --format=:x", "commit -m 'Docs: what push --mirror does'", "stash push -m +x", "fetch origin +a:b", "-C /x push origin x",
].map(git);
