/**
 * The shared rule for which declared terms count as personal data.
 *
 * WHY A PLAIN MODULE. `filterTerms` used to live inside
 * `tests/unit/no-personal-data-tracked.test.ts`, and importing it from there
 * REGISTERED that file's tests as a side effect: every importer re-ran its
 * whole tracked-tree scan (about 3 redundant scans per run of
 * `scripts/check-security.test.ts`). A test file is not a library; this one is.
 */

const ACCOUNT_OF_SERVICE = new Set([
  "runner", "ubuntu", "root", "admin", "build", "builder", "jenkins",
  "circleci", "travis", "vsts", "vagrant", "docker", "codespace", "gitpod",
  "github-actions", "actions", "nobody", "user", "test",
  // the accounts offload runs test-touched as, on the node (/srv/offload) and in the PC's WSL: machines, not people
  "offload", "devsrv",
]);

// The permanent node's runners run with HOME=/srv/rh-<i> (rh-0..N, rh-l1..): machines, not people.
// ci.yml names /srv/rh-1 on purpose, so without this unit failed on runner 1 only (10/12).
const RUNNER_HOME = /^rh-l?\d+$/;

/** Lowercase, dedup, length threshold and service accounts: the rule in one place. */
export function filterTerms(raw: string[]): string[] {
  return [...new Set(raw.map((t) => t.trim().toLowerCase()))]
    .filter((t) => t.length >= 4 && !ACCOUNT_OF_SERVICE.has(t) && !RUNNER_HOME.test(t));
}
