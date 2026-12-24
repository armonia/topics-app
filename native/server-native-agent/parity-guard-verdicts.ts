/** A small tree of folders both sides judge the same commands against. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

export function fixture() {
  // Outside the temp roots, so that what is here counts as somebody's project.
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "target/guard-fixture-")));
  const tmp = realpathSync(mkdtempSync("/tmp/topics-guard-parity-"));
  const proj = join(base, "proj");
  const home = join(base, "home");
  for (const d of [join(proj, "src"), join(proj, "node_modules"), join(proj, "copy/node_modules"), join(proj, "keep/inner"), join(home, "x"), join(tmp, "a/sub")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(proj, "src/a"), "a");
  symlinkSync(join(proj, "src"), join(tmp, "link"));
  symlinkSync(join(tmp, "a"), join(proj, "into-tmp"));
  symlinkSync("/nowhere", join(tmp, "dangling"));
  symlinkSync(join(tmp, "loop"), join(tmp, "loop"));
  const prod = join(base, "prod");
  mkdirSync(prod);
  spawnSync("git", ["-C", prod, "init", "-q", "-b", "main"]);

  const scopes: (Record<string, unknown> | null)[] = [
    null,
    {},
    { cwd: proj },
    { cwd: join(tmp, "a"), tempDir: tmp },
    { cwd: proj, tempDir: join(base, "turn"), createdPaths: [join(proj, "x"), join(proj, "src"), join(tmp, "link")] },
    { cwd: proj, worktreeRoot: proj, deletableFolders: [join(proj, "keep"), "/srv/data", "relative", "/"] },
    { cwd: tmp },
    { cwd: home },
    { cwd: "/" },
    { cwd: join(tmp, "link") },
    { cwd: "relative/dir", tempDir: "" },
    { cwd: prod, productionRoot: prod },
  ];
  return { base, tmp, proj, home, prod, scopes, dispose: () => { rmSync(base, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true }); } };
}
