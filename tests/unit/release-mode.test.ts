/**
 * Release mode's two server-side doors (openspec change release-immutabile).
 *
 *   - TOPICS_STATE_ROOT moves the state root out of the read-only release WITHOUT declaring a
 *     data instance: if it changed the socket names, the first switch would lose the live
 *     ai-bridge and PTY bridge (every running turn and terminal).
 *   - a test process ignores it: every child of the live server inherits it, and an agent's
 *     `bun test` must never resolve the live state.
 *   - a land deploys a release only for the live checkout and only in release mode.
 * @covers RELEASE-09
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envDataDir, stateDirTarget } from "../../scripts/lib/state/data-dir";
import { releaseDeployArgv } from "../../server/lib/release-deploy";

describe("TOPICS_STATE_ROOT", () => {
  const prod = { NODE_ENV: "production" } as NodeJS.ProcessEnv;

  it("is the state root of a release, below the two data-instance variables", () => {
    expect(stateDirTarget("/rel", { ...prod, TOPICS_STATE_ROOT: "/state" }, "/r/server.ts")).toBe("/state");
    expect(stateDirTarget("/rel", { ...prod, TOPICS_STATE_ROOT: "/state", DATA_DIR: "/d" }, "/r/server.ts")).toBe("/d");
    expect(stateDirTarget("/rel", prod, "/r/server.ts")).toBe("/rel");
  });

  it("does not declare a data instance, so socket names stay those of the checkout", () => {
    expect(envDataDir({ ...prod, TOPICS_STATE_ROOT: "/state" })).toBeUndefined();
  });

  it("is ignored by a test process", () => {
    expect(stateDirTarget("/rel", { NODE_ENV: "test", TOPICS_STATE_ROOT: "/state" }, "/r/server.ts")).toBe("/rel");
  });
});

describe("releaseDeployArgv", () => {
  const live = mkdtempSync(join(tmpdir(), "live-"));
  const alias = join(mkdtempSync(join(tmpdir(), "alias-")), "topics-app");
  symlinkSync(live, alias);
  const on = { TOPICS_RELEASE_CMD: "/r/scripts/release.sh", TOPICS_LIVE_CHECKOUT: live } as NodeJS.ProcessEnv;

  it("deploys main of the live checkout, also when named through a symlink", () => {
    expect(releaseDeployArgv(alias, on)).toEqual(["bash", "/r/scripts/release.sh", "deploy", "main"]);
  });

  it("does nothing for another repo or outside release mode", () => {
    expect(releaseDeployArgv(tmpdir(), on)).toBeNull();
    expect(releaseDeployArgv(live, { TOPICS_LIVE_CHECKOUT: live } as NodeJS.ProcessEnv)).toBeNull();
  });
});
