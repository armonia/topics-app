/**
 * @covers MUSE-01
 */
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createBinResolver } from "./cli-bin";

const ENV_VAR = "TOPICS_TEST_FAKE_CLI_BIN";
const dirs: string[] = [];

afterEach(() => {
  delete process.env[ENV_VAR];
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
  process.env[ENV_VAR] = first;
  const bin = createBinResolver({
    agentId: "muse",
    binary: "topics-fake-cli-xyz",
    envVar: ENV_VAR,
    windowsDirs: [],
    posixPaths: [],
  });
  expect(bin.resolve()).toBe(first);

  // Uninstalled: the memoized answer must not survive the file.
  rmSync(first);
  delete process.env[ENV_VAR];
  expect(bin.resolve()).toBeNull();

  // Reinstalled elsewhere: the resolver finds the new path.
  const second = fakeBinary();
  process.env[ENV_VAR] = second;
  expect(bin.resolve()).toBe(second);
});
