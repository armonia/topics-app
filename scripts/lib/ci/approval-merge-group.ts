/**
 * WHAT THE MERGE QUEUE ALREADY KNOWS ABOUT THE CARD BEING APPROVED.
 *
 * A pull request's CI runs no e2e: the whole suite runs in the merge group. So a person approving reads
 * "all checks green" on a branch that already fell there. Card d9569283 (PR #4965, 21-22/12) was
 * approved three times while the same specs broke four groups in a row.
 *
 * Two questions, asked of GitHub at approval time:
 *   - did the newest merge group with a verdict go red on the code (`classifyEjection`), and does the
 *     pull request still carry what that group tested? Green clears, a fall of the infrastructure says
 *     nothing and the one before it is read. The CONTENT is compared, never the head sha: a realign or a
 *     rebase changes the sha and fixes nothing (every head of #4965 was new, its broken file was not);
 *   - does the pull request touch `client/src` while its own CI skipped the e2e? Then say so.
 *
 * GitHub silent or unreadable never holds an approval: the queue still tests before main moves.
 */

export interface FailedTest { file: string; title: string | null }

const TEST_FILE = String.raw`(?:[\w.@-]+\/)+[\w.@-]+\.(?:test|spec)\.[cm]?[tj]sx?`;
/** A line of `gh run view --log-failed`: job, step, timestamp, then the message. */
const LOG_PREFIX = /^(?:[^\t]*\t[^\t]*\t)?\uFEFF?(?:\d{4}-\d\d-\d\dT[\d:.]+Z ?)?/;
const SUMMARY_HEAD = /^\s*\d+ (failed|flaky|passed|skipped|interrupted|did not run)\b/;
const SUMMARY_ENTRY = new RegExp(String.raw`^\s+\[[\w-]+\] › (${TEST_FILE}):\d+:\d+ › (.*?)\s*$`);
const UNIT_FAILURE = new RegExp(String.raw`✗\s+(${TEST_FILE}) › (.*?)\s*$`);
const ANY_MARK = new RegExp(String.raw`[✗✘]\s.*?(${TEST_FILE})`);

/**
 * The failed tests a job log names. Playwright's closing "N failed" block is the list that counts (a ✘
 * line may be a retry that later passed); the sharded unit runner marks them with ✗. A log cut before
 * any of the two falls back to every marked file.
 */
export function failedTestsOf(log: string): FailedTest[] {
  const found = new Map<string, FailedTest>();
  const add = (file: string, title: string | null) => found.set(`${file}\n${title ?? ""}`, { file, title });
  const marked = new Set<string>();
  // Two Playwright processes share a shard's log, each line tagged `[p1]`/`[p2]`.
  const section = new Map<string, string>();
  for (const line of log.split("\n")) {
    let body = line.replace(/\r$/, "").replace(LOG_PREFIX, "");
    const proc = /^\[p\d+\] /.exec(body)?.[0] ?? "";
    body = body.slice(proc.length);
    const head = SUMMARY_HEAD.exec(body);
    if (head) { section.set(proc, head[1]!); continue; }
    const entry = SUMMARY_ENTRY.exec(body);
    if (entry && section.has(proc)) {
      if (section.get(proc) === "failed") add(entry[1]!, entry[2]!.replace(/[\s─]+$/, ""));
      continue;
    }
    section.delete(proc);
    const unit = UNIT_FAILURE.exec(body);
    if (unit) add(unit[1]!, unit[2]!);
    const mark = ANY_MARK.exec(body);
    if (mark) marked.add(mark[1]!);
  }
  return found.size ? [...found.values()] : [...marked].map((file) => ({ file, title: null }));
}

