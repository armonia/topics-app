"""Final failed Playwright specs per job, from `gh run view --log-failed`.

Reads the end-of-run summary of each worker ("N failed" followed by the
`[chromium] › tests/e2e/x.spec.ts:L:C › ...` lines), not the progress lines:
a test that failed once and passed on retry is listed under "flaky", not here.
Prints one `job<TAB>spec` line per failed spec, and `job<TAB>-` for a job whose
log has no Playwright summary at all (it failed for another reason).
"""
import re
import sys

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
HEADER = re.compile(r"^(\d+) (failed|flaky|passed|skipped|did not run|interrupted)\b")
SPEC = re.compile(r"^\[(?:chromium|webkit|firefox)[^\]]*\] › (tests/e2e/[^:\s]+\.spec\.ts):")

mode: dict[tuple[str, str], str | None] = {}
failed: set[tuple[str, str]] = set()
jobs: set[str] = set()
for raw in open(sys.argv[1], encoding="utf-8", errors="replace"):
    parts = raw.rstrip("\n").split("\t", 2)
    if len(parts) < 3:
        continue
    job, _step, rest = parts
    jobs.add(job)
    rest = ANSI.sub("", rest)
    rest = re.sub(r"^\S+Z ", "", rest)
    m = re.match(r"^(\[p\d+\])?(.*)$", rest)
    worker, body = (m.group(1) or ""), m.group(2).strip()
    key = (job, worker)
    h = HEADER.match(body)
    if h:
        mode[key] = h.group(2)
        continue
    if mode.get(key) == "failed":
        s = SPEC.match(body)
        if s:
            failed.add((job, s.group(1)))
        elif body and not body.startswith("["):
            mode[key] = None

for job in sorted(jobs):
    specs = sorted(s for j, s in failed if j == job)
    if specs:
        for s in specs:
            print(f"{job}\t{s}")
    else:
        print(f"{job}\t-")
