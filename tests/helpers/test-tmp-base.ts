/**
 * WHERE THE SCRATCH ROOTS OF A TEST RUN LIVE.
 *
 * THE DEFECT (19/12, merge group of #4651, unit job 155964182831). `testTmpDir`
 * and the orphan guard wrote under a hard-coded `/tmp/topics-test`, a folder
 * shared by every run on the host. The unit runner gives each test file a
 * private `TMPDIR` and then judges the real temp folder: with a second run
 * writing to the shared base at the same time (load 9.7 on 16 cores), the
 * check saw `/tmp/topics-test/primary-a-gYUIHm` appear and failed the run with
 * no red test.
 *
 * THE RULE. The base is `<os.tmpdir()>/topics-test`, i.e. inside the `TMPDIR`
 * of the run. A run's roots are then invisible to every other run, and the
 * runner removes them with the rest of its private folder.
 *
 * THE ONE EXCEPTION. A unix socket path must stay under 104 characters on
 * macOS, where `os.tmpdir()` is `/var/folders/…/T/`. When the base under
 * `TMPDIR` would be longer than `MAX_BASE_LENGTH`, the short legacy base is
 * used: there is no private `TMPDIR` to honour in that case, only a developer
 * machine. The unit runner's own `TMPDIR` is short and always qualifies.
 *
 * Import-free on purpose (only `node:` modules): the orphan watchdog imports it.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The short fixed base used when the base under `TMPDIR` is too long for a socket path. */
export const LEGACY_TEST_TMP_BASE = "/tmp/topics-test";

/** The folder name under the temp root; `scripts/test-unit-shards.ts` knows it too. */
export const TEST_TMP_BASE_NAME = "topics-test";

/** Longest base that still leaves room for a socket path under 104 characters. */
const MAX_BASE_LENGTH = 60;

/** The base `testTmpDir` hands its roots out under, for the `TMPDIR` of this process. */
export function testTmpBase(tmpRoot: string = process.env.TMPDIR || tmpdir()): string {
  const candidate = join(tmpRoot, TEST_TMP_BASE_NAME);
  return process.platform === "win32" || candidate.length <= MAX_BASE_LENGTH ? candidate : LEGACY_TEST_TMP_BASE;
}
