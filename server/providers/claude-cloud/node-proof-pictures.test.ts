/**
 * The pictures of a cloud session come back with the branch: committed under
 * `PROOF_DIR`, removed in the next commit, read from the history.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { runGit } from "../../../scripts/lib/git/run-git";
import { PROOF_DIR } from "../../services/cloud-visual-proof";
import { deliveryBundle } from "./delivery-bundle";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x00]);
let root: string;
let repo: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "proof-pictures-")); repo = join(root, "repo"); mkdirSync(repo); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A CI runner has no git identity: the commits carry their own.
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv(IDENTITY) });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

describe("pictures on the delivery branch", () => {
  test("are read from the history byte for byte, though the tip no longer has them", async () => {
    sh("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a");
    sh("add", "-A"); sh("commit", "-qm", "base");
    sh("checkout", "-qb", "work");
    mkdirSync(join(repo, PROOF_DIR));
    writeFileSync(join(repo, PROOF_DIR, "after.png"), PNG);
    symlinkSync("/etc/hostname", join(repo, PROOF_DIR, "link.png"));
    sh("add", "-f", PROOF_DIR); sh("commit", "-qm", "pictures");
    sh("rm", "-rq", PROOF_DIR); sh("commit", "-qm", "remove pictures");
    sh("checkout", "-q", "main");

    const git = (args: string[], cwd: string) => runGit(cwd, args, { timeoutMs: 30_000 });
    const out = await deliveryBundle({ repo, originUrl: repo, branch: "work", git });
    expect(out.result.empty).toBe(false);
    expect(out.pictures.map((p) => p.name)).toEqual(["after.png"]);
    expect([...out.pictures[0]!.bytes]).toEqual([...PNG]);
  });
});
