/**
 * The Linux packages are built on an old Ubuntu and what they ask of glibc is
 * read before the release can go out. Built on 26.04 the app asked for 2.43 and
 * did not start on 24.04.
 *
 * Text scan of the workflow, like the other workflow tests: no YAML dependency.
 * @covers RELEASE-13
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareVersions, requiredGlibc } from "../../scripts/check-linux-glibc";

const ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(ROOT, "scripts/check-linux-glibc.ts");
const WF = readFileSync(join(ROOT, ".github/workflows/tauri-release.yml"), "utf8");

const NEEDS = `
Version needs section '.gnu.version_r' contains 1 entry:
 Addr: 0x0000000000000808  Offset: 0x000808  Link: 7 (.dynstr)
  000000: Version: 1  File: libc.so.6  Cnt: 3
  0x0010:   Name: GLIBC_2.4  Flags: none  Version: 4
  0x0020:   Name: GLIBC_2.39  Flags: none  Version: 3
  0x0030:   Name: GLIBC_2.2.5  Flags: none  Version: 2
`;

describe("release: the glibc the Linux packages ask for", () => {
  it("takes the highest version as a number, not as text", () => {
    expect(requiredGlibc(NEEDS)).toBe("2.39");
    expect(compareVersions("2.4", "2.39")).toBeLessThan(0);
    expect(compareVersions("2.43", "2.39")).toBeGreaterThan(0);
    expect(requiredGlibc("No version information found in this file.")).toBeNull();
  });

  // dpkg-deb and readelf are Linux tools; the check itself runs on the Linux leg only.
  const tools = process.platform === "linux" && Bun.which("dpkg-deb") !== null && Bun.which("readelf") !== null;

  it.skipIf(!tools)("fails a package above the ceiling, passes one at it, fails an empty one", () => {
    const dir = mkdtempSync(join(tmpdir(), "glibc-test-"));
    try {
      const pack = (name: string, program: boolean) => {
        const tree = join(dir, name);
        mkdirSync(join(tree, "DEBIAN"), { recursive: true });
        mkdirSync(join(tree, "usr/bin"), { recursive: true });
        writeFileSync(
          join(tree, "DEBIAN/control"),
          `Package: ${name}\nVersion: 1\nArchitecture: all\nMaintainer: t\nDescription: t\n`,
        );
        if (program) copyFileSync("/bin/ls", join(tree, "usr/bin/app"));
        else writeFileSync(join(tree, "usr/bin/app"), "#!/bin/sh\n");
        const deb = join(dir, `${name}.deb`);
        expect(Bun.spawnSync(["dpkg-deb", "--build", tree, deb]).exitCode).toBe(0);
        return deb;
      };
      const run = (max: string, deb: string) => Bun.spawnSync([process.execPath, SCRIPT, max, deb]).exitCode;
      const real = pack("real", true);
      expect(run("99.0", real)).toBe(0);
      expect(run("2.1", real)).toBe(1);
      expect(run("99.0", pack("empty", false))).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the Linux leg builds on an Ubuntu no newer than the ceiling, in its own caches", () => {
    const images = [...WF.matchAll(/^ {10}- \{ os: (ubuntu-[^,]+),/gm)].map((m) => m[1]);
    expect(images).toHaveLength(1);
    expect(["ubuntu-22.04", "ubuntu-24.04"]).toContain(images[0]!);
    expect(WF).toContain("key: ${{ matrix.os }}");
    expect(WF).toContain("key: webrtc-bridge-${{ runner.os }}-${{ matrix.os }}-");
  });

  it("the built .deb is checked at 2.39, after the build, on Linux", () => {
    const build = WF.indexOf("uses: tauri-apps/tauri-action@");
    const check = WF.indexOf("bun scripts/check-linux-glibc.ts 2.39 desktop-tauri/src-tauri/target/release/bundle/deb/*.deb");
    expect(build).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(build);
    expect(WF.slice(build, check)).toContain("if: runner.os == 'Linux'");
  });
});
