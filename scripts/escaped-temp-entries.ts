import { readdirSync, lstatSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { TEST_TMP_BASE_NAME } from "../tests/helpers/test-tmp-base.ts";
import { withoutPathsOfOtherRuns } from "./stray-ai-bridges.ts";

/**
 * Where a test can leave something in spite of the private `TMPDIR` of its
 * file: the real temp folder (a hard-coded path). The base of `testTmpDir` is
 * NOT judged: it lives under the `TMPDIR` of the file (tests/helpers/test-tmp-base.ts),
 * so what a run puts there is removed with the run, and what another run on the
 * same host puts in the shared `/tmp/topics-test` is not this run's to answer
 * for (merge group of #4651, 19/12: `primary-a-gYUIHm` failed a run with no red test).
 */
export const OUTER_TEMP_ROOTS: readonly string[] = [tmpdir()];

/** The names directly under `dir`, or none when it cannot be read. */
export function snapshotEntries(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}

/** The names under `dir` now that were not in `before`, sorted. */
export function newEntries(before: ReadonlySet<string>, dir: string): string[] {
  return [...snapshotEntries(dir)].filter((name) => !before.has(name)).sort();
}

/**
 * Entries a self-hosted runner's own system services leave in the real temp
 * folder, not a test: `systemd-private-*` is `PrivateTmp` for a systemd unit
 * (e.g. systemd-timedated), `snap-private-tmp` is the snap equivalent. A
 * agent CLIs running on the same runner (`cc-socks`, `claude-<uid>`). A
 * closed, name-only list (rule zero): no machine name, and an unlisted entry
 * still fails the check.
 */
const SYSTEM_TEMP_ENTRY_PATTERNS: readonly RegExp[] = [/^systemd-private-/, /^snap-private-tmp/, /^cc-socks$/, /^claude-\d+$/];

/**
 * The run root of ANOTHER runner on the same host: `mkdtempSync(tmpdir()/tu-)`
 * at the start of `main`. This run's own root is already removed when the check
 * looks, so a `tu-*` entry that appeared meanwhile belongs to a concurrent run
 * (seen on 19/12 with two runs started together), not to a test.
 */
export function isOtherRunRoot(name: string): boolean {
  return /^tu-[A-Za-z0-9]{6}$/.test(name);
}

/** Whether `name` is a known system entry (a CI runner's own service), not a test leak. */
export function isSystemTempEntry(name: string): boolean {
  return SYSTEM_TEMP_ENTRY_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Whether `path` belongs to another user. The tests run as the runner's user and cannot create an entry
 * owned by someone else, so such an entry is another tenant of the server: on 13/12 the Topics node on
 * the same host wrote `/tmp/topics-mcp` (user `topics`) during a merge-queue run and failed it.
 * An entry that cannot be read stays judged (false): it may be a test's. The entry itself is asked
 * (`lstat`), never what a symlink points to: a test's link to a root-owned file is still the test's.
 */
export function isOtherUsersEntry(path: string, userId: number | undefined = process.getuid?.()): boolean {
  if (userId === undefined) return false;
  try {
    return lstatSync(path).uid !== userId;
  } catch {
    return false;
  }
}

/**
 * The entries that appeared in the real temp roots during the run and are this
 * run's leak: everything new, minus what is provably another tenant's (a system
 * service, another run's private root, another user's entry) and minus scratch
 * a live process of another run is still using.
 */
export function escapedTempEntries(runId: string, before: readonly ReadonlySet<string>[]): string[] {
  const candidates = OUTER_TEMP_ROOTS.flatMap((dir, i) =>
    newEntries(before[i]!, dir)
      // A `topics-test` folder in the real temp root is another run's (or a developer's): this run's own lives under its private TMPDIR.
      .filter((name) => !(dir === tmpdir() && name === TEST_TMP_BASE_NAME))
      // A self-hosted runner is a whole server with its own services.
      .filter((name) => !isSystemTempEntry(name))
      // Another run's private root, not this run's: only own entries are judged.
      .filter((name) => !isOtherRunRoot(name))
      .map((name) => join(dir, name))
      .filter((path) => !isOtherUsersEntry(path)));
  // Scratch a live process of another run is using is that run's, not a leak of ours.
  return withoutPathsOfOtherRuns(runId, candidates);
}
