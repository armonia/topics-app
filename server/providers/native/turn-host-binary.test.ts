/**
 * The server at boot and the turn host's binary: built when the checkout has
 * none, checked by running it, and reported in the error log when it does not work.
 * The build is a stand-in (`TOPICS_TURN_HOST_BUILD_CMD`), the script that runs it
 * is the real one.
 *
 * @covers CCLI-04
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootTurnHost, missingHostMessage, probeTurnHost, requireTurnHost, TurnHostStartError } from "./turn-host-binary";

const REPO = resolve(import.meta.dir, "../../..");
const roots: string[] = [];
const savedBuild = process.env.TOPICS_TURN_HOST_BUILD_CMD;
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  if (savedBuild === undefined) delete process.env.TOPICS_TURN_HOST_BUILD_CMD; else process.env.TOPICS_TURN_HOST_BUILD_CMD = savedBuild;
});

/** A checkout with the crate's sources and no binary; `build` is what stands in for cargo. */
function checkout(build: string) {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-boot-")));
  roots.push(tree);
  const crate = join(tree, "native/turn-host");
  mkdirSync(join(crate, "src"), { recursive: true });
  mkdirSync(join(tree, "scripts"));
  for (const f of ["Cargo.toml", "Cargo.lock", "src/main.rs"]) writeFileSync(join(crate, f), "");
  cpSync(join(REPO, "scripts/ensure-turn-host.sh"), join(tree, "scripts/ensure-turn-host.sh"));
  process.env.TOPICS_TURN_HOST_BUILD_CMD = build;
  return { tree, bin: join(crate, "target/release/turn-host") };
}
/** Writes a program at the place cargo leaves the binary. */
const leaves = (program: string) => `mkdir -p target/release && printf '#!/bin/sh\\n${program}\\n' > target/release/turn-host && chmod +x target/release/turn-host`;

async function boot(tree: string, env: Record<string, string> = {}) {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const ok = await bootTurnHost({ tree, env });
    return { ok, said: errors.mock.calls.map((c) => String(c[0])).join("\n") };
  } finally {
    errors.mockRestore();
  }
}

describe.skipIf(process.platform === "win32")("the turn host at boot", () => {
  test("a checkout with no binary builds it, whoever launched the server", async () => {
    const f = checkout(leaves("cat > /dev/null"));
    const r = await boot(f.tree);
    expect(r.ok).toBe(true);
    expect(existsSync(f.bin)).toBe(true);
    expect(r.said).toContain("building it now");
    expect(r.said).not.toContain("CANNOT START");
  });

  test("a build that fails is said, with the path and the cure", async () => {
    const f = checkout("exit 101");
    const r = await boot(f.tree);
    expect(r.ok).toBe(false);
    expect(r.said).toContain("NATIVE TURNS CANNOT START");
    expect(r.said).toContain(f.bin);
    expect(r.said).toContain("scripts/ensure-turn-host.sh");
  });

  test("a binary that does not run is said, with what it answered", async () => {
    const f = checkout(leaves("echo wrong machine >&2; exit 126"));
    const r = await boot(f.tree);
    expect(r.ok).toBe(false);
    expect(r.said).toContain("it exited 126: wrong machine");
  });

  test("a binary named by hand is checked, not built", async () => {
    const f = checkout("touch built; exit 1");
    const named = join(f.tree, "mine");
    const r = await boot(f.tree, { TOPICS_NATIVE_HOST_BIN: named });
    expect(r.ok).toBe(false);
    expect(r.said).toContain(`missing at ${named}`);
    expect(existsSync(join(f.tree, "native/turn-host/built"))).toBe(false);
  });

  test("a file that is not a program, and one that never ends, are reasons too", async () => {
    const f = checkout("true");
    const plain = join(f.tree, "plain");
    writeFileSync(plain, "x");
    expect(await probeTurnHost(plain)).toContain("EACCES");
    const stuck = join(f.tree, "stuck");
    writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(stuck, 0o755);
    expect(await probeTurnHost(stuck, 300)).toBe("it did not exit within 0.3 s");
  });

  test("a turn that finds no binary waits for the build at boot, and a Stop ends the wait", async () => {
    const f = checkout(`sleep 1 && ${leaves("cat > /dev/null")}`);
    const env = { TOPICS_NATIVE_HOST_BIN: f.bin };
    const booting = boot(f.tree);
    const stop = new AbortController();
    const stopped = requireTurnHost(env, stop.signal).catch((e: unknown) => e);
    stop.abort("user");
    expect(await stopped).toBeInstanceOf(TurnHostStartError);
    expect(await requireTurnHost(env)).toBe(f.bin);
    expect((await booting).ok).toBe(true);
    rmSync(f.bin);
    expect(await requireTurnHost(env).catch((e: unknown) => e)).toBeInstanceOf(TurnHostStartError);
  });

  test("the cure fits who reads it: build it in a checkout, install the app again where there are no sources", () => {
    expect(missingHostMessage("/x/turn-host")).toContain("scripts/ensure-turn-host.sh");
    const installed = missingHostMessage("/x/turn-host", join(tmpdir(), "no-sources-here"));
    expect(installed).toContain("install Topics again");
    expect(installed).not.toContain("ensure-turn-host.sh");
  });
});
