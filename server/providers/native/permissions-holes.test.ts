/**
 * What the delete guard judges: what a turn owns, links and moves, `find`, git.
 * Commands are only judged, never run; the few folders that must exist are made here.
 * @covers RT-07, RT-12
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, levelFor, watchTurnCreations } from "./permissions";
import { FORCED_PUSHES, ORDINARY_PUSHES } from "../../../tests/helpers/push-forms";

// Outside the temp folders, so it counts as somebody's project.
const base = realpathSync(mkdtempSync(join(process.cwd(), ".guard-holes-")));
const project = join(base, "project");
const home = join(base, "home", "Documents");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(project, "src", "keep.txt"), "x");
const tmp = realpathSync(mkdtempSync("/tmp/guard-holes-"));
symlinkSync(project, join(tmp, "old-link"));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const allows = (command: string, createdPaths = new Set<string>(), cwd = project) =>
  decide("bash", { command }, "auto-apply", { cwd, createdPaths }).allow;

/** The turn as the loop runs it: each call is watched, "runs" (`effect`), then counts. */
function turn(tool: string, input: Record<string, unknown>, effect: () => void = () => {}): Set<string> {
  const created = new Set<string>();
  const settle = watchTurnCreations(tool, input, project);
  effect();
  settle(created);
  return created;
}

describe("1. only what did not exist before is the turn's own", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["bash", { command: "grep -rn mkdir src" }, "rm -rf src"],
    ["bash", { command: `echo mkdir ${home}` }, `rm -rf ${home}`],
    ["bash", { command: "mkdir -p src" }, "rm -rf src"],
    ["bash", { command: `mkdir -p ${project}` }, `rm -rf ${project}`],
    ["edit_file", { path: "src/keep.txt" }, "rm -f src/keep.txt"],
    ["write_file", { path: "src/keep.txt" }, "rm -f src/keep.txt"],
  ];
  for (const [tool, input, rm] of cases) {
    test(`${tool} ${JSON.stringify(input)} does not hand over ${rm}`, () => {
      expect(allows(rm, turn(tool, input))).toBe(false);
    });
  }
  test("a mkdir that never ran owns nothing that shows up later", () => {
    const created = turn("bash", { command: "true || mkdir later" });
    expect(allows("rm -rf later", created)).toBe(false);
  });
  test("what a link or a move of the same command already holds is not made by it", () => {
    for (const [command, effect, rm] of [
      ["ln -s src alias && mkdir -p alias/sub", () => symlinkSync(join(project, "src"), join(project, "alias")), "rm -rf alias/sub"],
      ["mv src lib && mkdir -p lib", () => renameSync(join(project, "src"), join(project, "lib")), "rm -rf lib"],
      ["mv src/* lib && mkdir -p lib", () => renameSync(join(project, "src"), join(project, "lib")), "rm -rf lib"],
      ["mv src a && mv a b && mkdir -p b", () => renameSync(join(project, "src"), join(project, "b")), "rm -rf b"],
    ] as const) {
      mkdirSync(join(project, "src", "sub"), { recursive: true });
      const created = turn("bash", { command }, effect);
      expect(allows(rm, created), command).toBe(false);
      rmSync(join(project, "alias"), { force: true });
      for (const moved of ["lib", "b"]) if (existsSync(join(project, moved))) renameSync(join(project, moved), join(project, "src"));
    }
    const made = turn("bash", { command: "ln -s src alias && mkdir -p alias/fresh" }, () => {
      symlinkSync(join(project, "src"), join(project, "alias"));
      mkdirSync(join(project, "alias", "fresh"));
    });
    expect(allows("rm -rf alias/fresh", made)).toBe(true);
    rmSync(join(project, "src", "fresh"), { recursive: true });
    rmSync(join(project, "alias"));
  });
  test("what the turn really made stays its own", () => {
    for (const [command, path] of [["mkdir -p made/deep", "made/deep"], ["cd src && mkdir inner", "src/inner"], ["sudo mkdir -m 755 other", "other"], ["git worktree add -b topic wt", "wt"]] as const) {
      const full = join(project, path);
      const created = turn("bash", { command }, () => mkdirSync(full, { recursive: true }));
      expect(allows(`rm -rf ${full}`, created), command).toBe(true);
      rmSync(full, { recursive: true });
    }
    const created = turn("write_file", { path: "new.txt" }, () => writeFileSync(join(project, "new.txt"), ""));
    expect(allows("rm -f new.txt", created)).toBe(true);
    rmSync(join(project, "new.txt"));
  });
});

describe("2. links and moves made by the same command", () => {
  for (const command of [
    `ln -s ${project} ${tmp}/l && rm -rf ${tmp}/l/src`,
    `ln -s ${project}/src ${tmp}/l; rm -rf ${tmp}/l/`,
    `ln -sfn ${project} ${tmp}/l && rm -rf ${tmp}/l/*`,
    `ln --symbolic -t ${tmp} ${project}/src && rm -rf ${tmp}/src/`,
    `cd ${tmp} && ln -s ${project} l && cd l && rm -rf src`,
    `ln -s ${project} ${tmp}/l && find ${tmp}/l/ -delete`,
    `mv ${project}/src ${tmp}/x && rm -rf ${tmp}/x`,
    `mv src ${tmp}/x && rm -rf ${tmp}/x`,
    `mv src ${tmp}/x && mv ${tmp}/x ${tmp}/y && rm -rf ${tmp}/y`,
    `mv -t ${tmp} src && rm -rf ${tmp}/src`,
    `mkdir ${tmp}/bin && mv src ${tmp}/bin/ && rm -rf ${tmp}/bin`,
    `mv src/* ${tmp}/x/ && rm -rf ${tmp}/x`,
    `sudo mv src ${tmp}/x && rm -rf ${tmp}/x*`,
    `mv src/* ${tmp}/ && rm -f ${tmp}/keep.txt`,
    `cd ${tmp}/old-link && find . -delete`,
    `mv src ${tmp}/$NAME && rm -rf ${tmp}`,
    `mv src ${tmp}/b-$(cat ../VERSION) && rm -rf ${tmp}`,
    `mv src ${tmp}/x/../b-$ID && rm -rf ${tmp}`,
    `mv src ${tmp}/diff-$A..$B && rm -rf ${tmp}`,
    `mv src ${tmp}/src-$(date +%s) && rm -rf ${tmp}`,
    `mv src "${tmp}/backup-$STAMP"; rm -rf ${tmp}`,
    `mv src notes.txt ${tmp}/$D/ && rm -rf ${tmp}`,
    `mv src ${tmp}/b-$ID && rm -rf ${tmp}/b-*`,
    `ln -s ${project} ${tmp}/$NAME && rm -rf ${tmp}/*`,
    `mv src/keep-$V.txt ${tmp}/q && rm -rf ${tmp}/q`,
    `find src -type f -exec mv {} ${tmp}/$D/ \\; && rm -rf ${tmp}`,
    `mv src/* ${tmp}/lib && mkdir -p x && rm -rf ${tmp}/lib`,
    `find src -name '*.txt' -exec mv {} ${tmp}/q/ \\; && rm -rf ${tmp}/q`,
    `find src -type f -exec mv -t ${tmp}/q {} + && rm -rf ${tmp}/q`,
    `find . -maxdepth 1 -name src -exec sudo mv {} ${tmp}/q \\; && rm -rf ${tmp}/q`,
    `find src -maxdepth 0 -exec ln -s ${project}/src ${tmp}/fl \\; && rm -rf ${tmp}/fl/`,
    `find ${project}/src -maxdepth 0 -exec ln -s {} ${tmp}/fl \\; && rm -rf ${tmp}/fl/`,
  ]) {
    test(`refused: ${command.replaceAll(base, "$B").replaceAll(tmp, "$T")}`, () => expect(allows(command)).toBe(false));
  }
  test("links and moves that lose nothing stay allowed", () => {
    for (const command of [
      `ln -s ${project} ${tmp}/l && ls ${tmp}/l && rm -f ${tmp}/l`,
      `ln -s ${project} ${tmp}/l && rm -rf ${tmp}/l`,
      `rm -rf ${tmp}/x && mv src ${tmp}/x`,
      `mv ${tmp}/a ${tmp}/b && rm -rf ${tmp}/b`,
      `mv ${tmp}/gen/out.ts src/out.ts && rm -rf ${tmp}/gen`,
      `mv notes.txt notes.old && rm -rf ${tmp}/x`,
      `find ${tmp}/logs -name '*.log' -exec mv {} ${tmp}/q/ \\; && rm -rf ${tmp}/q`,
      "find . -name '*.orig' -exec mv {} /tmp/orig/ \\;",
      `mv ${tmp}/tool-$(uname -m) ${tmp}/tool && rm -rf ${tmp}`,
      `mv ${tmp}/dist-$(cat ../VERSION) ${tmp}/dist && rm -rf ${tmp}`,
      `mv ${tmp}/diff-$A..$B ${tmp}/p && rm -rf ${tmp}`,
      `mv ${tmp}/$V..bak ${tmp}/p && rm -rf ${tmp}`,
      `cd ${tmp} && mv tool-$VERSION tool && rm -rf ${tmp}`,
      `mv ${tmp}/file-$(date +%s) ${tmp}/latest && rm -rf ${tmp}`,
      `mv "${tmp}/app-$VER" ${tmp}/app && ls ${tmp}/app && rm -rf ${tmp}/app`,
      `mv ${tmp}/out-$ID.log ${tmp}/out.log && find ${tmp} -delete`,
      `for v in a b; do mv ${tmp}/$v.txt ${tmp}/all/; done; rm -rf ${tmp}`,
      "mv /tmp/build-* /tmp/out-guard/ && rm -rf /tmp/out-guard",
      "mv /tmp/x-$ID /tmp/y-guard && rm -rf /tmp/y-guard",
      "mv notes.txt /tmp/notes-$(date +%s) && rm -rf /tmp/work-guard",
    ]) expect(allows(command), command).toBe(true);
  });
});

describe("3. find that deletes is judged as rm on the same paths", () => {
  for (const command of [
    "find . -delete",
    "find -delete",
    "find src -type f -delete",
    "find . -name '*.ts' -delete",
    "find . -type f -exec rm {} +",
    "find src -type f -exec rm {} \\;",
    `find ${project} -exec /bin/rm -f {} \\;`,
    "find . -type f -execdir rm {} \\;",
    "find . -delete -empty",
    "find . -empty -o -delete",
    "sudo find . -delete",
    "bash -c 'find . -delete'",
    "find ~ -delete",
    `find ${tmp} -exec rm ${project}/src/keep.txt \\;`,
    `find "$DIR" -delete`,
    "find . -exec xargs rm {} \\;",
    "find . -exec setsid rm {} +",
    "find . -exec flock /tmp/l rm {} +",
    "find . -exec unbuffer rm {} \\;",
  ]) {
    test(`refused: ${command.replaceAll(base, "$B").replaceAll(tmp, "$T")}`, () => expect(allows(command)).toBe(false));
  }
  test("a search, an empty-folder sweep and a sweep of temp folders stay allowed", () => {
    for (const command of [
      "find . -name '*.ts'",
      "find . -type f -exec grep -l rm {} +",
      "find . -type d -empty -delete",
      `find ${tmp} -delete`,
      `find ${tmp}/logs -name '*.log' -exec rm {} \\;`,
      "find /tmp/build-* -type f -delete",
    ]) expect(allows(command), command).toBe(true);
  });
});

describe("4. git spellings of the operations already refused", () => {
  for (const command of [
    "git clean -d -f",
    "git clean --force -d",
    "git -C . clean -fd",
    "git clean -q -d --forc",
    "git reset -q --hard",
    "git -C . reset --hard",
    "git -c core.quotepath=false reset --quiet --hard HEAD",
    "git checkout -- .",
    "git -C . checkout -q HEAD -- ./",
    "git checkout .",
    "git checkout -q -f HEAD",
    "git switch --force main",
    "git restore .",
    "git restore -q --source=HEAD --staged --worktree :/",
    "git -C . restore -- .",
    "git stash && git stash clear",
    "git stash drop",
    "git -C . stash drop -q stash@{0}",
    "sudo git -C . clean -fd",
    "bash -c 'git -C . reset --hard'",
    "find . -maxdepth 0 -exec git reset -q --hard \\;",
    "find . -name .git -execdir git clean -d --force \\;",
    "find . -maxdepth 0 -exec git -C {} stash clear \\;",
    "find . -maxdepth 0 -exec env git -C . restore -q . \\;",
    "git checkout -- *",
    "git checkout -- ./*",
    "git checkout -- **",
    "git checkout -- .*",
    "git restore *",
    "git restore ':/*'",
    "git restore ..",
    "git restore -- ../..",
    "git restore $PWD",
    'git restore "${PWD}"',
    "git restore $PWD/",
    'git restore "$PWD/."',
    'git checkout -- "$PWD"/*',
    "git -c clean.requireForce=false clean -dx",
    "git -C . -c clean.requireforce=0 clean -d",
  ]) {
    test(`refused: ${command}`, () => expect(allows(command)).toBe(false));
  }
  test("the harmless neighbours stay allowed", () => {
    for (const command of [
      "git clean -n", "git clean --dry-run -d", "git reset HEAD~1", "git reset --soft HEAD~1", "git checkout main", "git checkout -- src/a.ts",
      "git checkout -b topic", "git restore --staged .", "git restore -S .", "git restore src/a.ts", "git stash", "git stash pop", "git stash list",
      "git commit -m 'reset --hard is gone'",
      "git checkout -- *.ts", "git restore src/*", "git checkout -- ../a.ts", "git restore $FILE", "git restore $PWD/src/a.ts", "git restore $PWDX", "git diff ...main", "git -c clean.requireForce=false clean -n", "git -c clean.requireForce=true clean -d", "git log --grep='git stash drop'", "git switch -c topic",
      "find . -maxdepth 2 -name .git -execdir git status --short \\;", "find . -name '*.ts' -exec git log -1 -- {} \\;", "find . -type f -exec grep -l git {} +", "find . -name git -type d",
    ]) expect(allows(command), command).toBe(true);
  });
});

describe("5. globs, the turn's own folder and the levels", () => {
  const own = join(base, "turn");
  mkdirSync(join(own, "sub"), { recursive: true });
  symlinkSync(project, join(own, "out"));
  writeFileSync(join(tmp, "plain.txt"), "x");

  test("a glob over a temp folder answers for what the command moved into it", () => {
    for (const command of [
      `mv src/keep.txt ${tmp}/ && rm -f ${tmp}/k*`,
      `mv src/keep.txt ${tmp}/kept && rm -f ${tmp}/k*`,
      `mv src/* ${tmp}/ && rm -f ${tmp}/k*`,
      `ln -s ${project} ${tmp}/pl && rm -rf ${tmp}/pl/s*`,
    ]) expect(allows(command), command).toBe(false);
    for (const command of [
      `rm -f ${tmp}/zzz*`,
      `mv src/keep.txt ${base}/elsewhere && rm -f ${tmp}/k*`,
      `mv ${tmp}/plain.txt ${tmp}/moved && rm -f ${tmp}/mov*`,
      `ln -s ${project}/src ${tmp}/lk && rm -f ${tmp}/l*`,
    ]) expect(allows(command), command).toBe(true);
  });
  test("the turn's temp folder is its own, wherever its links lead is not", () => {
    const inTurn = (command: string) => decide("bash", { command }, "auto-apply", { cwd: project, tempDir: own }).allow;
    expect(inTurn(`rm -rf ${own}/sub`)).toBe(true);
    expect(inTurn(`rm -rf ${own}/out/src`)).toBe(false);
    expect(inTurn(`rm -rf ${project}/src`)).toBe(false);
  });
  test("a path named by the turn is its own only when the call made it", () => {
    expect([...turn("write_file", {})]).toEqual([]);
    const full = join(project, "abs.txt");
    expect([...turn("edit_file", { path: full }, () => writeFileSync(full, ""))]).toEqual([full]);
    rmSync(full);
    const sub = join(project, "src", "made");
    expect([...turn("bash", { command: "mkdir made", cwd: "src" }, () => mkdirSync(sub))]).toEqual([sub]);
    rmSync(sub, { recursive: true });
  });
  test("chmod and the autonomy levels read as before", () => {
    expect(allows("chmod  -R  777 src")).toBe(false);
    // The text floor still stops these however they are spaced, as before.
    for (const command of ['echo "git  reset  --hard"', 'echo "git  clean  -xf"']) expect(allows(command), command).toBe(false);
    expect([levelFor("ask"), levelFor("yolo"), levelFor("auto-apply"), levelFor("nonsense")]).toEqual(["ask", "yolo", "auto-apply", "auto-apply"]);
    // Only bash runs a command: the same text in another tool's input is not judged as one.
    expect(decide("write_file", { path: "a", command: "rm -rf /etc" }, "auto-apply").allow).toBe(true);
    const asked = decide("bash", { command: "ls" }, "ask");
    expect(asked.allow ? "" : asked.reason).toContain("non modificare");
  });
});
describe("ordinary commands", () => {
  // Refused before these rules too: text that only names a refused command, and two cleanups the guard cannot prove.
  const refusedBefore = [
    'git commit -m "docs: why git reset --hard is refused"', 'git commit -m "chore: git clean -fd note"', 'git grep -n "rm -rf" -- server',
    'find . -type f -exec grep -l "rm -rf" {} +', "cd /tmp/work && rm -rf out && mkdir out", 'echo "git reset --hard is not allowed" ',
  ];
  test("none of the sample is refused that was allowed before", () => {
    const sample = readFileSync(join(import.meta.dir, "../../../tests/fixtures/guard-normal-commands.txt"), "utf8")
      .split("\n").filter((line) => line && !line.startsWith("#"));
    expect(sample.length).toBeGreaterThanOrEqual(200);
    const scope = { cwd: "/home/x/project", tempDir: "/tmp/topics-turn-x" }; // allow-shared-tmp: judged as text, never created
    const refused = sample.filter((command) => !decide("bash", { command }, "auto-apply", scope).allow);
    expect(refused.map((c) => c.trim())).toEqual(refusedBefore.map((c) => c.trim()));
  });
});

describe("moves in a row: a delete behind more than twelve is refused unread", () => {
  const moves = (n: number) => Array.from({ length: n }, (_, i) => `mv ${tmp}/m/f${i} ${tmp}/m/`).join("; ");
  test("twelve are read, and quickly", () => {
    const started = performance.now();
    expect(allows(`${moves(12)}; rm -rf ${tmp}/m`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  test("thirteen before a delete are refused", () => {
    expect(allows(`${moves(13)}; rm -rf ${tmp}/m`)).toBe(false);
  });
  test("many moves with nothing deleted still run", () => {
    expect(allows(moves(40))).toBe(true);
  });
});

describe("a forced push is read up to the end of its own command", () => {
  test("every ordinary push of the table runs, whatever follows it on the line", () => {
    expect(ORDINARY_PUSHES.filter((c) => !allows(c))).toEqual([]);
  });
  test("every forced one is still refused", () => {
    expect(FORCED_PUSHES.filter((c) => allows(c))).toEqual([]);
  });
});

describe("how the words around a delete are read", () => {
  const passing = [
    "rm --interactive a", "rm --verbose --dir a", "rm --one-file-system --preserve-root a", "rm --version", "rm -v -i -d a",
    "rm - a", "rm -- -r a", "rm -- a -rf", "git rm a", "git log --grep rm -r",
    "env -S \"ls $Z\"", "env -S 'ls -la'", "bash -- clean.sh", "bash --rcfile /tmp/r -c 'ls'",
    "cat x | bash", "cat x | bash clean.sh && rm a", "cat x | bash -c 'cat' && rm a", "cat x | grep -c . && rm a",
  ];
  test.each(passing)("passes: %s", (command) => {
    expect(allows(command)).toBe(true);
  });

  const refused = [
    "rm -r -- a", "rm -{r,f} a", "rm -{v,i} a", "git rm -r a",
    ...["stdbuf", "caffeinate", "taskpolicy", "chrt", "watch", "unbuffer", "setsid"].map((launcher) => `${launcher} git -C . reset -q --hard`),
    "find /tmp/x -execdir rm -f a \\;", "find /tmp/x -exec rm -f $Z {} \\;",
    "find src -exec mv {} /tmp/y \\; && rm -rf /tmp/y", "find -exec mv {} /tmp/y \\; && rm -rf /tmp/y", "find $Z -exec mv {} /tmp/y \\; && rm -rf /tmp/y",
    "env -S \"rm -rf $Z\"", "env -S 'ls' \"$Z\" && rm a", "bash --rcfile x -c 'rm -rf src'", "bash --init-file x -c 'rm -rf src'",
    "eval <<< 'rm -rf src'", ". /dev/stdin <<'E'\nrm -rf src\nE", "cat x | bash && rm a", "cat x | source /dev/stdin && rm a",
  ];
  test.each(refused)("refused: %s", (command) => {
    expect(allows(command)).toBe(false);
  });

  test("the mode given to mkdir is not a folder the turn made", () => {
    for (const flag of ["-m", "--mode"]) {
      const created = turn("bash", { command: `mkdir ${flag} 700 fresh${flag}` }, () => {
        for (const name of ["700", `fresh${flag}`]) mkdirSync(join(project, name), { recursive: true });
      });
      expect(allows(`rm -rf fresh${flag}`, created)).toBe(true);
      expect(allows("rm -rf 700", created)).toBe(false);
      rmSync(join(project, "700"), { recursive: true });
    }
  });
});
