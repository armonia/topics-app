// TEMPORARY: memory by process group (mean / peak, MB) and seconds per test of one round.
const fs = require("fs");
const [label, dir] = process.argv.slice(2);
const rows = fs.readFileSync(`${dir}/samples.jsonl`, "utf8").trim().split("\n").map(JSON.parse);
const mb = (kb) => Math.round(kb / 1024);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const families = [
  ["ALL OF OURS", (n) => !n.startsWith("rest:")],
  ["family: test browser", (n) => n.startsWith("browser:")],
  ["family: server's browser", (n) => n.startsWith("server browser:")],
  ["family: playwright", (n) => n.startsWith("playwright:")],
  ["family: test server", (n) => n.startsWith("server:")],
];
const names = [...new Set(rows.flatMap((r) => Object.keys(r.groups)))];
const stat = (name, series) => ({ name, mean: mb(mean(series)), peak: mb(Math.max(...series)) });
const sum = (r, keep) => Object.entries(r.groups).reduce((a, [n, v]) => (keep(n) ? a + v : a), 0);
const table = [
  stat("WHOLE MACHINE used", rows.map((r) => r.used)),
  ...families.map(([n, keep]) => stat(n, rows.map((r) => sum(r, keep)))),
  ...names
    .map((n) => stat(n, rows.map((r) => r.groups[n] || 0)))
    .sort((a, b) => b.mean - a.mean)
    .filter((s) => s.peak >= 15),
];
const tests = { passed: 0, failed: 0, skipped: 0, flaky: 0, ms: 0, runs: 0, failures: [] };
for (const k of [1, 2]) {
  const report = JSON.parse(fs.readFileSync(`${dir}/report-${k}.json`, "utf8"));
  const walk = (suite) => {
    for (const s of suite.suites || []) walk(s);
    for (const spec of suite.specs || [])
      for (const t of spec.tests) {
        const key = { expected: "passed", unexpected: "failed", skipped: "skipped", flaky: "flaky" }[t.status];
        tests[key]++;
        if (key !== "passed" && key !== "skipped") tests.failures.push(`${spec.file}: ${spec.title.slice(0, 60)}`);
        for (const r of t.results) if (r.status !== "skipped") (tests.ms += r.duration), tests.runs++;
      }
  };
  for (const s of report.suites) walk(s);
}
const perTest = tests.runs ? tests.ms / tests.runs / 1000 : 0;
const wall = rows.at(-1).t;
const result = { label, wall, perTest: Number(perTest.toFixed(3)), tests: { ...tests, ms: undefined }, table };
fs.writeFileSync(`${dir}/result.json`, JSON.stringify(result));
const lines = [
  `wall ${wall} s, ${perTest.toFixed(2)} s per test, passed ${tests.passed} failed ${tests.failed} flaky ${tests.flaky} skipped ${tests.skipped}`,
  ...table.map((s) => `${s.name}: mean ${s.mean}, peak ${s.peak}`),
  ...tests.failures.map((f) => `not clean: ${f}`),
];
console.log(lines.join("\n"));
// Annotations are readable without downloading anything, job logs and artifacts are not.
if (process.env.GITHUB_ACTIONS) console.log(`::notice title=${process.env.BENCH_JOB || "local"} ${label}::${lines.join("%0A")}`);
