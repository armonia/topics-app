/**
 * Forms of `[ … ]` read by both engines. `hidden` is a deletion no guard can name, `plain` one that names
 * its command: each test file has its own, on a folder that does not exist.
 */
export const bracketForms = (hidden: string, plain: string) => ({
  refused: [
    ...[hidden, plain].flatMap((payload) => [
      `[ -n "$(${payload})" ]`, `[ -f \`${payload}\` ]`, `[ -f x ] && ${payload}`, `[ -f x ]; ${payload}`, `if [ -f x ]; then ${payload}; fi`,
    ]),
    `[ -v 'a[$(${plain})]' ]`,
    // A file with that name, or any other glob where the command goes, is not `test`.
    "./[ -f /opt/x", "/opt/bin/[ -rf y", "[a] -f /opt/x", "[* -rf y", "$X[ -f /opt/x", "sudo [ -f /opt/x ] && $C -rf y",
  ],
  allowed: [
    "[ -f a.txt ]", "[ ! -f a.txt ]", "[ -d /opt/x ] && echo yes", "until [ -f /opt/x/done ]; do date; done",
    "if [ -f package.json ]; then bun run build; fi", "[ -r /etc/hosts -a -f x ] || echo no", "[ \"$A\" = b ] && echo yes", "[[ -f a.txt ]]", "test -f /opt/x",
  ],
});
