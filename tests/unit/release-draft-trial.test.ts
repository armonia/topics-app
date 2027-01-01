/**
 * A TRIAL BUILD CANNOT BE PUBLISHED (tauri-release.yml, input `draft_version`).
 *
 * The 3.0 is built as a draft before anybody decided to ship it. What is proved
 * here: the only command of the workflow that makes a release public is one
 * step; that step is skipped for a trial whatever `publish` says; run anyway, it
 * refuses; and the shell that picks the release never touches a public one, nor
 * lets a later release ship what a trial built.
 *
 * The scripts are the ones of the workflow, run with a `gh` that records what it
 * is asked.
 * @covers RELEASE-12
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluate, truthy } from "../../scripts/workflow-expression";

const WORKFLOW = readFileSync(resolve(import.meta.dir, "../../.github/workflows/tauri-release.yml"), "utf8");
const LINES = WORKFLOW.split("\n").filter((l) => !/^\s*#/.test(l));
const MARKER = /TRIAL_MARKER: '(.+)'/.exec(WORKFLOW)![1]!;

function step(name: string): { condition: string; script: string } {
  const start = LINES.findIndex((l) => l === `      - name: ${name}`);
  expect(start).toBeGreaterThanOrEqual(0);
  let end = start + 1;
  while (end < LINES.length && !/^ {0,6}\S/.test(LINES[end]!)) end++;
  const body = LINES.slice(start, end);
  const run = body.findIndex((l) => /^ {8}run: \|$/.test(l));
  return {
    condition: /^ {8}if: (.+)$/m.exec(body.join("\n"))?.[1] ?? "",
    script: body.slice(run + 1).map((l) => l.slice(10)).join("\n"),
  };
}

const PUBLISH = "Publish the release";
const PICK = "Create or reuse the draft release";

const scratch = mkdtempSync(join(tmpdir(), "draft-trial-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

/** Runs a step's script. `release` is what GitHub holds under the tag. */
function runStep(script: string, env: Record<string, string>, release: { id: number; draft: boolean; body: string } | null, tagExists = false) {
  const dir = mkdtempSync(join(scratch, `${++runs}-`));
  const calls = join(dir, "calls");
  writeFileSync(join(dir, "found.json"), release ? JSON.stringify(release) : "");
  writeFileSync(join(dir, "body"), release?.body ?? "");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
printf '%s ' "$@" >> "${calls}"; echo >> "${calls}"
case "$*" in
  *"-X POST"*) echo 99 ;;
  *"-X DELETE"*|*"-X PATCH"*) ;;
  *per_page*) cat "${dir}/found.json" ;;
  *) cat "${dir}/body" ;;
esac
`,
  );
  writeFileSync(join(dir, "git"), `#!/bin/sh\nexit ${tagExists ? 0 : 2}\n`);
  for (const program of ["gh", "git"]) chmodSync(join(dir, program), 0o755);
  const done = Bun.spawnSync(["bash", "-c", script], {
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, "out"), REPO: "o/r", TRIAL_MARKER: MARKER, DRAFT_VERSION: "", ...env },
  });
  const asked = existsSync(calls) ? readFileSync(calls, "utf8") : "";
  return { exit: done.exitCode, asked, published: /draft=false|make_latest/.test(asked) };
}

const TRIAL = { DRAFT_VERSION: "3.0.0", TAG: "tauri-v3.0.0", COMMITISH: "abc", ID: "7" };
const NORMAL = { TAG: "tauri-v3.0.0", COMMITISH: "abc", ID: "7" };
const trialDraft = { id: 7, draft: true, body: MARKER };
const plainDraft = { id: 7, draft: true, body: "notes" };
const publicRelease = { id: 7, draft: false, body: "notes" };

describe("a trial build of tauri-release is never published", () => {
  it("one step alone can make a release public", () => {
    const able = LINES.filter((l) => /draft=false|make_latest|releaseDraft:\s*false|gh release (create|edit)/.test(l));
    expect(able).toHaveLength(1);
    expect(step(PUBLISH).script).toContain(able[0]!.trim());
  });

  it("that step is skipped for a trial, whatever `publish` and the builds say", () => {
    const { condition } = step(PUBLISH);
    const runsFor = (inputs: Record<string, unknown>, result = "success") => truthy(evaluate(condition, { inputs, needs: { build: { result } } }));
    for (const publish of [true, false, null, "true"]) {
      for (const result of ["success", "failure", "skipped"]) expect(runsFor({ draft_version: "3.0.0", publish }, result)).toBe(false);
    }
    // A normal release still goes out: a tag push has no inputs at all.
    expect(runsFor({})).toBe(true);
    expect(runsFor({ draft_version: "", publish: true })).toBe(true);
  });

  it("run anyway, it refuses a trial and a trial's draft", () => {
    const { script } = step(PUBLISH);
    for (const [env, release] of [[TRIAL, trialDraft], [TRIAL, plainDraft], [NORMAL, trialDraft]] as const) {
      const done = runStep(script, env, release);
      expect(done.exit).not.toBe(0);
      expect(done.published).toBe(false);
    }
    const normal = runStep(script, NORMAL, plainDraft);
    expect(normal.exit).toBe(0);
    expect(normal.published).toBe(true);
  });

  it("makes a draft with its marker, and replaces only its own", () => {
    const { script } = step(PICK);
    const fresh = runStep(script, TRIAL, null);
    expect(fresh.exit).toBe(0);
    expect(fresh.asked).toContain("draft=true");
    expect(fresh.asked).toContain(`body=${MARKER}`);
    // Published by hand by mistake, it is not what the updater calls latest.
    expect(fresh.asked).toContain("prerelease=true");
    expect(fresh.asked).toContain("do not publish");
    const again = runStep(script, TRIAL, trialDraft);
    expect(again.exit).toBe(0);
    expect(again.asked).toMatch(/-X DELETE repos\/o\/r\/releases\/7[\s\S]*-X POST/);
    for (const [release, tag] of [[publicRelease, false], [plainDraft, false], [null, true]] as const) {
      const refused = runStep(script, TRIAL, release, tag);
      expect(refused.exit).not.toBe(0);
      expect(refused.asked).not.toMatch(/-X (POST|DELETE|PATCH)/);
    }
  });

  it("the real release does not ship what a trial built", () => {
    const { script } = step(PICK);
    const real = runStep(script, NORMAL, trialDraft);
    expect(real.exit).toBe(0);
    expect(real.asked).toMatch(/-X DELETE[\s\S]*-X POST/);
    expect(real.asked).not.toContain(MARKER);
    expect(real.asked).toContain("prerelease=false");
    // Its own unfinished draft is taken up again, as before.
    expect(runStep(script, NORMAL, plainDraft).asked).not.toMatch(/-X (POST|DELETE)/);
  });

  it("neither tags the commit nor takes a tag of its own", () => {
    const { condition } = step("Create the tag now (publish=false only)");
    const tags = (DRAFT_VERSION: string) => truthy(evaluate(condition, { env: { DRAFT_VERSION }, inputs: { publish: false } }));
    expect(tags("3.0.0")).toBe(false);
    expect(tags("")).toBe(true);
    // Whatever `tag` says, a trial is the version it was asked to be.
    const tag = /RELEASE_TAG: (.+)/.exec(WORKFLOW)![1]!;
    expect(evaluate(tag, { inputs: { draft_version: "3.0.0", tag: "tauri-v2.0.0" }, github: { ref_name: "main" } })).toBe("tauri-v3.0.0");
    expect(evaluate(tag, { inputs: { tag: "tauri-v2.0.0" }, github: { ref_name: "main" } })).toBe("tauri-v2.0.0");
    expect(evaluate(tag, { inputs: {}, github: { ref_name: "tauri-v2.0.1" } })).toBe("tauri-v2.0.1");
  });

  it("two runs of one version wait for each other", () => {
    const lock = /^concurrency:\n  group: tauri-release-\$\{\{ (.+) \}\}\n  cancel-in-progress: false$/m.exec(WORKFLOW);
    expect(lock).not.toBeNull();
    expect(evaluate(lock![1]!, { inputs: { draft_version: "3.0.0" }, github: { ref_name: "main" } })).toBe("tauri-v3.0.0");
    expect(evaluate(lock![1]!, { inputs: {}, github: { ref_name: "tauri-v3.0.0" } })).toBe("tauri-v3.0.0");
  });

  it("ends red if the trial's release turns out public", () => {
    const { script } = step("The trial build is still a draft");
    const env = { ...TRIAL, RELEASE_TAG: "tauri-v3.0.0" };
    // The stand-in `gh` answers `--jq .draft` with the body.
    expect(runStep(script, env, { id: 7, draft: true, body: "true" }).exit).toBe(0);
    expect(runStep(script, env, { id: 7, draft: false, body: "false" }).exit).not.toBe(0);
  });

  it("takes only a version as `draft_version`, and builds the packages with it", () => {
    const bump = 'bash scripts/bump-version.sh "$DRAFT_VERSION"';
    // Once to check the tag, once on each runner that builds.
    expect(LINES.filter((l) => l.includes(bump))).toHaveLength(2);
    const { script } = step("Give the trial build its version");
    expect(script).toContain(bump);
    // The bump itself stays out: it would rewrite this checkout.
    const check = script.replace(bump, "true");
    expect(runStep(check, { DRAFT_VERSION: "3.0.0" }, null).exit).toBe(0);
    for (const bad of ["v3.0.0", "3.0", "3.0.0-rc1"]) expect(runStep(check, { DRAFT_VERSION: bad }, null).exit).not.toBe(0);
  });
});

