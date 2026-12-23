/**
 * RT-12: the strict proof of the rm guard is a CLOSED list (third security review
 * of card 53912e8f). Each row runs where the pre-parser floor refuses, so only the
 * proof can let it through: a `cd` into a real temp folder followed by an rm of a
 * relative target (which the floor reads against the project), with one more
 * command in between. A command off the list must leave the refusal standing.
 * @covers RT-12
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decide } from "./permissions";

const T = realpathSync(mkdtempSync(join(tmpdir(), "topics-proof-")));
mkdirSync(join(T, "sub"));
writeFileSync(join(T, "file"), "");
afterAll(() => rmSync(T, { recursive: true, force: true }));

const SCOPE = { tempDir: "/tmp/topics-turn-proof", cwd: "/home/x/project" }; // allow-shared-tmp: judged as text, never created

const allowed = (command: string) => decide("bash", { command: command.replaceAll("<T>", T) }, "auto-apply", SCOPE).allow;

/** `cd <T> && <middle> && rm -rf build`: passes only when the middle command is on the list. */
const MIDDLE: [string, boolean][] = [
  ["echo hi", true],
  ["true", true],
  ["mkdir -p a", true],
  ["ls -la", true],
  ["touch f", true],
  ["echo 'a b'", true],
  ["echo \"a\"", true],
  ["echo $'a'", true],
  ["/bin/echo hi", true],
  ["/usr/bin/true", true],
  ["/usr/local/bin/ls", true],
  ["/usr/sbin/ls", true],
  ["/sbin/ls", true],
  ["/opt/homebrew/bin/ls", true],
  ["npm uninstall p", true],
  ["npm rm @scope/p", true],
  ["npm rm -g p", true],
  ["npm rm --global p", true],
  ["npm rm --save p", true],
  ["npm rm --no-save p", true],
  ["npm rm --save-dev p", true],
  ["npm rm -D p", true],
  ["npm rm p.js-x_y", true],
  ["git rm --cached f", true],
  ["git rm --cached -q f", true],
  ["git rm --cached --quiet f", true],
  ["git rm --cached -r f", true],
  ["git rm --cached -- -n", true],
  ["echo ~", false],
  ["echo a*", false],
  ["echo a?", false],
  ["echo [a]", false],
  ["echo \"$x\"", false],
  ["echo \"a$x\"", false],
  ["echo $x", false],
  ["echo ${x}", false],
  ["FOO=1 echo hi", false],
  ["cat f", false],
  ["git status", false],
  ["builtin echo hi", false],
  ["command ls", false],
  ["/tmp/echo hi", false],
  ["./ls", false],
  ["/usr/bin/../bin/ls", false],
  ["/opt/homebrew/sbin/ls", false],
  ["/usr/local/lib/ls", false],
  ["npm rm -x p", false],
  ["npm rm -S p", false],
  ["npm rm ../p", false],
  ["npm rm .p", false],
  ["npm rm _p", false],
  ["npm rm @scope/", false],
  ["npm rm @/p", false],
  ["npm rm p/q", false],
  ["npm rm p:q", false],
  ["npm ls p", false],
  ["npm install p", false],
  ["npm rm \"$p\"", false],
  ["yarn rm p", false],
  ["git rm f", false],
  ["git rm --cached -n f", false],
  ["git rm -- --cached", false],
  ["git rm --cache f", false],
  ["git --cached rm f", false],
  ["git rm --cached \"$f\"", false],
  ["cd <T>/sub", true],
  ["cd <T>/.", true],
  ["cd <T>/missing", false],
  ["cd <T>/file", false],
  ["cd <T> <T>", false],
  ["cd", false],
  ["cd -P <T>", false],
  ["cd sub", false],
  ["cd <T>/sub/..", false],
  ["cd \"$T\"", false],
];

describe("RT-12: the proof clears only the commands on its closed list", () => {
  for (const [middle, ok] of MIDDLE) {
    test(`${ok ? "allows" : "blocks"}: ${JSON.stringify(middle)}`, () => {
      expect(allowed(`cd <T> && ${middle} && rm -rf build`)).toBe(ok);
    });
  }
});

/** The rm itself, after `cd <T> &&`: options among -r -R -f -v -d, owned literal targets. */
const RM: [string, boolean][] = [
  ["rm -rf build", true],
  ["rm -R build", true],
  ["rm -d -f build", true],
  ["rm -v -f build", true],
  ["rm -rf -- build", true],
  ["rm -rf -- -x", true],
  ["rm -rf -- {a,b}", true],
  ["rm -rf b*", true],
  ["rm -rf {a,b}", true],
  ["rm -rf build-$$", true],
  ["rm -rf build build2", true],
  ["rm -rf build && rm -rf build2", true],
  ["rm -rf build 2>/dev/null", true],
  ["rm -rf build && ls | echo", true],
  ["rm -rf sub/x", true],
  ["rm -rf -i build", false],
  ["rm -f --recursive build", false],
  ["rm -rf && rm -rf build", false],
  ["rm -rf ''", false],
  ["rm -rf -{a,b}", false],
  ["rm -rf .*", false],
  ["rm -rf ../x", false],
  ["rm -rf build /usr/x", false],
  ["rm -rf /usr/x*", false],
  ["rm -rf $x", false],
  ["rm -rf build > $(f)", false],
  ["rm -rf build; echo rm", false],
  ["rm -rf build (", false],
  ["rm -rf build || true", false],
  ["X=1 rm -rf build", false],
];

describe("RT-12: an rm the proof clears", () => {
  for (const [rm, ok] of RM) {
    test(`${ok ? "allows" : "blocks"}: ${JSON.stringify(rm)}`, () => {
      expect(allowed(`cd <T> && ${rm}`)).toBe(ok);
    });
  }
});

describe("RT-12: where a cd leaves the shell", () => {
  test("only a cd that surely ran moves the cwd", () => {
    expect(allowed("cd <T>; rm -rf build")).toBe(false);
    expect(allowed("cd <T> || rm -rf build")).toBe(false);
    expect(allowed("cd <T> && echo | cd /usr && rm -rf build")).toBe(false);
    expect(allowed("cd <T> && echo | true && rm -rf build")).toBe(true);
    expect(allowed("cd <T> && cd /usr; rm -rf build")).toBe(false);
  });

  test("without a cwd a relative target is never proven", () => {
    const command = `cd ${T} && cd /usr && rm -rf build`;
    expect(decide("bash", { command }, "auto-apply", { tempDir: "/tmp/topics-turn-proof" }).allow).toBe(false); // allow-shared-tmp: judged as text, never created
    expect(decide("bash", { command: "rm -rf build" }, "auto-apply", { tempDir: "/tmp/topics-turn-proof" }).allow).toBe(false); // allow-shared-tmp: judged as text, never created
  });
});
