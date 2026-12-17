/**
 * @covers MUSE-01
 */
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createBinResolver } from "./cli-bin";

const OVERRIDE_KEY = "TOPICS_TEST_FAKE_CLI_BIN";
const dirs: string[] = [];

afterEach(() => {
  delete process.env[OVERRIDE_KEY];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-bin-"));
  dirs.push(dir);
  const bin = join(dir, "topics-fake-cli-xyz");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  return bin;
}

test("a cached path that vanished from disk is dropped and resolved again", () => {
  const first = fakeBinary();
  process.env[OVERRIDE_KEY] = first;
  const bin = createBinResolver({
    agentId: "muse",
    binary: "topics-fake-cli-xyz",
    envVar: OVERRIDE_KEY,
    windowsDirs: [],
    posixPaths: [],
  });
  expect(bin.resolve()).toBe(first);

  // Uninstalled: the memoized answer must not survive the file.
  rmSync(first);
  delete process.env[OVERRIDE_KEY];
  expect(bin.resolve()).toBeNull();

  // Reinstalled elsewhere: the resolver finds the new path.
  const second = fakeBinary();
  process.env[OVERRIDE_KEY] = second;
  expect(bin.resolve()).toBe(second);
});
