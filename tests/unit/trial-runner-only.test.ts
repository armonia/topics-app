/**
 * THE TWO TRIALS OF THE APP ERASE THE DATA OF THE INSTALLED TOPICS.
 *
 * They install it, kill its processes and delete its folder, which is what a
 * throwaway GitHub runner is for. `CI=true` is no proof of being on one: it is
 * set in many shells of a person, and was all they asked for.
 *
 * Read, never run: a test that started them to see the refusal would do the
 * damage itself on the day the refusal goes missing.
 * @covers RELEASE-12
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const GUARD = 'if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {';

describe("the trials of the app run on a GitHub-hosted runner and nowhere else", () => {
  for (const file of ["scripts/app-trial/app-trial.ts", "scripts/update-trial/update-trial.ts"]) {
    it(file, () => {
      const source = readFileSync(resolve(ROOT, file), "utf8");
      const guard = source.indexOf(GUARD);
      expect(guard).toBeGreaterThan(0);
      expect(source.slice(guard, guard + 400)).toContain("process.exit(2)");
      // Nothing touches the machine before it, and no variable of a person's shell opens it.
      expect(source.slice(0, guard)).not.toMatch(/\b(rmSync|spawnSync|spawn|mkdirSync|writeFileSync|copyFileSync)\(/);
      expect(source).not.toMatch(/process\.env\.(CI|TOPICS_\w*TRIAL)\b/);
    });
  }
});
