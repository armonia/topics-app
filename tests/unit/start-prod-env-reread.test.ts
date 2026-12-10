/**
 * @covers PROCESS-14
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = join(import.meta.dir, "../../scripts/lib/server-env.sh");
const START_PROD = join(import.meta.dir, "../../scripts/start-prod.sh");

// Mimics the launch loop of start-prod.sh: snapshot once, then per launch
// restore + source the file, printing the env the "server" would get.
function launches(envFile: string, between: () => void, base: Record<string, string> = {}) {
  const loop = `
    source "${HELPER}"
    server_env_snapshot
    for i in 1 2; do
      server_env_restore
      [ -f "${envFile}" ] && source "${envFile}"
      echo "L$i:KEEP=\${TOPICS_T_KEEP-unset}:GONE=\${TOPICS_T_GONE-unset}:NEW=\${TOPICS_T_NEW-unset}:BASE=\${TOPICS_T_BASE-unset}"
      [ "$i" = 1 ] && touch "${envFile}.go" && while [ -f "${envFile}.go" ]; do sleep 0.05; done
    done`;
  const proc = Bun.spawn(["bash", "-c", loop], { env: { PATH: process.env.PATH ?? "", ...base }, stdout: "pipe" });
  // Wait for the first launch, edit the file, release the second.
  const wait = async () => {
    for (let i = 0; i < 200; i++) {
      if (await Bun.file(`${envFile}.go`).exists()) break;
      await Bun.sleep(25);
    }
    between();
    rmSync(`${envFile}.go`, { force: true });
  };
  return { proc, wait };
}

describe("start-prod re-reads ~/.topics-server-env in a clean environment", () => {
  test("a removed variable does not reach the relaunched server, an added one does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "env-reread-"));
    const file = join(dir, "env");
    writeFileSync(file, "export TOPICS_T_KEEP=1\nexport TOPICS_T_GONE=1\nexport TOPICS_T_BASE=file\n");
    const { proc, wait } = launches(
      file,
      () => writeFileSync(file, "export TOPICS_T_KEEP=1\n# export TOPICS_T_GONE=1\nexport TOPICS_T_NEW=2\n"),
      { TOPICS_T_BASE: "base" },
    );
    await wait();
    const out = (await new Response(proc.stdout).text()).trim().split("\n");
    rmSync(dir, { recursive: true, force: true });
    expect(out[0]).toBe("L1:KEEP=1:GONE=1:NEW=unset:BASE=file");
    expect(out[1]).toBe("L2:KEEP=1:GONE=unset:NEW=2:BASE=base");
  });

  test("start-prod.sh wires the snapshot before the first source and the restore in the loop", () => {
    const src = readFileSync(START_PROD, "utf8");
    const snap = src.indexOf("server_env_snapshot\n");
    const firstSource = src.indexOf('source "$HOME/.topics-server-env"');
    const restore = src.indexOf("  server_env_restore\n");
    const loop = src.indexOf('while [ "$SHUTTING_DOWN" != 1 ]');
    expect(snap).toBeGreaterThan(0);
    expect(snap).toBeLessThan(firstSource);
    expect(restore).toBeGreaterThan(loop);
  });
});
