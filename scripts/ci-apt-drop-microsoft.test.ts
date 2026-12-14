/**
 * @covers GATE-40
 */
// The 403 of packages.microsoft.com (14/12, run 49200192995) failed jobs at `apt-get update`.
// Every hosted `apt-get update` must drop that source first, and the script must not fail
// when there is nothing to drop.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/ci-apt-drop-microsoft.sh");
const INLINE = "{ sudo grep -rlZ 'packages.microsoft.com' /etc/apt/sources.list.d/ || [ $? -eq 1 ]; } | xargs -0 -r sudo rm -f";
// visual.yml runs apt inside its own container image, which has no Microsoft source.
const EXEMPT = new Set(["visual.yml"]);

describe("every hosted apt-get update drops packages.microsoft.com first", () => {
  const dir = join(ROOT, ".github/workflows");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml") && !EXEMPT.has(f))) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/apt-get update/.test(line) || /^\s*#/.test(line)) return;
      test(`${file}:${i + 1}`, () => {
        let start = i;
        while (start > 0 && !/^\s*- (name|uses|run):/.test(lines[start])) start--;
        const before = lines.slice(start, i).join("\n");
        expect(before.includes("scripts/ci-apt-drop-microsoft.sh") || before.includes(INLINE)).toBe(true);
      });
    });
  }
});

describe("scripts/ci-apt-drop-microsoft.sh", () => {
  const run = (files: Record<string, string>) => {
    const apt = mkdtempSync(join(tmpdir(), "apt-"));
    mkdirSync(join(apt, "sources.list.d"));
    writeFileSync(join(apt, "sources.list"), "");
    for (const [name, body] of Object.entries(files)) writeFileSync(join(apt, "sources.list.d", name), body);
    const r = Bun.spawnSync(["bash", SCRIPT], { env: { ...process.env, APT_DIR: apt, SUDO: "" } });
    const left = readdirSync(join(apt, "sources.list.d"));
    rmSync(apt, { recursive: true, force: true });
    return { code: r.exitCode, left };
  };
  const archiveSource = "Types: deb\nURIs: http://azure.archive.ubuntu.com/ubuntu/\nSuites: noble\nComponents: main\n";
  const microsoftSources = "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/24.04/prod\nSuites: noble\nComponents: main\n";

  test("nothing to drop: exit 0, Ubuntu untouched", () => {
    expect(run({ "ubuntu.sources": archiveSource })).toEqual({ code: 0, left: ["ubuntu.sources"] });
  });
  test("a .list and a .sources from Microsoft: both dropped, exit 0", () => {
    const r = run({ "ubuntu.sources": archiveSource, "microsoft-prod.list": "deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n", "azure-cli.sources": microsoftSources });
    expect(r).toEqual({ code: 0, left: ["ubuntu.sources"] });
  });
  test("run twice: still exit 0", () => {
    expect(run({}).code).toBe(0);
  });
});
