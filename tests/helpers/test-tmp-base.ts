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
 * THE RULE. The base is `<os.tmpdir()>/tt`, i.e. inside the `TMPDIR`
 * of the run. A run's roots are then invisible to every other run, and the
 * runner removes them with the rest of its private folder.
 *
 * NO FALLBACK. An earlier version fell back to `/tmp/topics-test` when the base
 * under `TMPDIR` passed 60 characters (a unix socket path must stay under 104
 * on macOS). The unit runner gives every file a `TMPDIR` of exactly that size
 * (`/var/folders/…/T/tu-XXXXXX/0`), so on macOS the cure was inert and the
 * shared folder was back. The base name is now short (`tt`) to leave room for
 * the socket instead, and the base never leaves `TMPDIR`.
 *
 * Import-free on purpose (only `node:` modules): the orphan watchdog imports it.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The folder name under the temp root; `scripts/test-unit-shards.ts` knows it too. */
export const TEST_TMP_BASE_NAME = "tt";

/** The base `testTmpDir` hands its roots out under, for the `TMPDIR` of this process. */
export function testTmpBase(tmpRoot: string = process.env.TMPDIR || tmpdir()): string {
  return join(tmpRoot, TEST_TMP_BASE_NAME);
}
