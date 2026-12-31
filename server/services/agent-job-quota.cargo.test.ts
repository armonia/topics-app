/**
 * @covers JOBQUOTA-01
 */
// The core quota exports CARGO_BUILD_JOBS, which outranks cargo's own config:
// it may only lower `build.jobs`, never raise it.
import { test, expect, describe, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TERMINAL_SESSIONS_DDL } from "../db/test-schema";
import { applyJobQuota, installQuotaShims, quotaChannelDir, writeLiveQuota } from "./agent-job-quota";

const temporaryRoots: string[] = [];
function temporaryRoot(): string {
  const dir = mkdtempSync(join(os.tmpdir(), "job-quota-cargo-"));
  temporaryRoots.push(dir);
  process.env.TOPICS_JOB_QUOTA_DIR = dir;
  return dir;
}
afterEach(() => {
  delete process.env.TOPICS_JOB_QUOTA_DIR;
  for (const d of temporaryRoots.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A database with one dispatched card at work, `topic:1`. */
function oneLiveAgent(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT NOT NULL UNIQUE)");
  db.run(`CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT, dispatch_weight TEXT,
    status TEXT NOT NULL DEFAULT 'in_progress', dispatch_state TEXT, archived INTEGER NOT NULL DEFAULT 0)`);
  db.run("CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idx INTEGER NOT NULL, topic_id TEXT, state TEXT NOT NULL DEFAULT 'running')");
  db.run(TERMINAL_SESSIONS_DDL);
  db.run("CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, max_agents INTEGER, max_agents_auto INTEGER)");
  db.run("INSERT INTO board_settings VALUES ('*', 4, 0)");
  db.run("INSERT INTO topics VALUES ('t1', 'topic:1')");
  db.run("INSERT INTO tasks (id, assigned_topic_id, dispatch_state) VALUES ('k1', 't1', 'working')");
  return db;
}

describe("the quota can only tighten cargo's own build.jobs", () => {
  /** A CARGO_HOME, a project directory and a `cargo` that prints what it was given. */
  function cargoBed(homeConfig: string | null) {
    const root = temporaryRoot();
    const cargoHome = join(root, "cargo-home");
    const project = join(root, "project", "nested");
    const tool = join(root, "tool");
    for (const dir of [cargoHome, project, tool]) mkdirSync(dir, { recursive: true });
    if (homeConfig !== null) writeFileSync(join(cargoHome, "config.toml"), homeConfig);
    for (const name of ["cargo", "make"]) {
      writeFileSync(join(tool, name), "#!/bin/sh\necho \"$CARGO_BUILD_JOBS $MAKEFLAGS\"\n", { mode: 0o755 });
    }
    writeLiveQuota("topic:1", 11);
    installQuotaShims("topic:1", tool);
    const run = (name = "cargo") =>
      execFileSync(join(quotaChannelDir("topic:1"), "bin", name), ["build"], {
        env: { PATH: "/usr/bin:/bin", HOME: root, CARGO_HOME: cargoHome },
        cwd: project,
        encoding: "utf8",
      }).trim();
    return { root, cargoHome, tool, run };
  }

  test("build.jobs = 4 in CARGO_HOME and a quota of 11: cargo gets 4, make keeps 11", () => {
    const bed = cargoBed("[build]\njobs = 4 # this machine\n");
    expect(bed.run()).toBe("4 -j11");
    expect(bed.run("make")).toBe("4 -j11");
  });

  test("no config, or none that says build.jobs: cargo gets the quota", () => {
    expect(cargoBed(null).run()).toBe("11 -j11");
    expect(cargoBed("[target.x]\njobs = 2\n# jobs = 3\n[build]\nrustflags = []\n").run()).toBe("11 -j11");
  });

  test("a config above the current directory outranks CARGO_HOME, and a higher one never widens", () => {
    const bed = cargoBed("build.jobs = 4\n");
    mkdirSync(join(bed.root, "project", ".cargo"));
    writeFileSync(join(bed.root, "project", ".cargo", "config"), "[build]\njobs = 2\n");
    expect(bed.run()).toBe("2 -j11");
    writeFileSync(join(bed.root, "project", ".cargo", "config"), "[build]\njobs = 64\n");
    expect(bed.run()).toBe("11 -j11");
  });

  test("the environment frozen at launch is capped by CARGO_HOME too", () => {
    const bed = cargoBed("[build]\njobs = 1\n");
    const db = oneLiveAgent();
    const env: Record<string, string> = { PATH: bed.tool, CARGO_HOME: bed.cargoHome };
    const jobs = applyJobQuota(db, "topic:1", env)!;
    expect(env.CARGO_BUILD_JOBS).toBe("1");
    expect(env.MAKEFLAGS).toBe(`-j${jobs}`);
  });
});
