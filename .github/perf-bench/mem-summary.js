// TEMPORARY: memory by process group, mean / peak / first quarter against last quarter (MB).
const fs = require("fs");
const rows = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map(JSON.parse);
const mb = (kb) => Math.round(kb / 1024);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const q = Math.max(1, Math.floor(rows.length / 4));
const line = (name, series) =>
  `${name}: mean ${mb(mean(series))}, peak ${mb(Math.max(...series))}, first quarter ${mb(mean(series.slice(0, q)))}, last quarter ${mb(mean(series.slice(-q)))}`;
const names = [...new Set(rows.flatMap((r) => Object.keys(r.groups)))];
const out = names
  .map((n) => [n, rows.map((r) => r.groups[n] || 0)])
  .sort((a, b) => mean(b[1]) - mean(a[1]))
  .filter(([, s]) => mb(Math.max(...s)) >= 20)
  .map(([n, s]) => line(n, s));
out.unshift(line("WHOLE MACHINE used", rows.map((r) => r.used)), `samples ${rows.length}, ${rows.at(-1).t} s`);
console.log(out.join("\n"));
console.log(`::notice title=memory pair ${process.env.PAIR}::${out.join("%0A")}`);
