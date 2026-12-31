// TEMPORARY: medians of the boot breakdown, one annotation per browser.
const fs = require("fs");
const rows = fs.readFileSync(process.env.BOOT_FILE, "utf8").trim().split("\n").map(JSON.parse);
const median = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
const collapse = (list) =>
  typeof list[0] === "number"
    ? median(list)
    : Object.fromEntries(Object.keys(list[0]).map((k) => [k, collapse(list.map((o) => o[k]))]));
for (const b of [...new Set(rows.map((r) => r.browserName))]) {
  const mine = rows.filter((r) => r.browserName === b).map(({ coldWall, cold, warm }) => ({ coldWall, cold, warm }));
  console.log(`::notice title=boot pair ${process.env.PAIR} ${b}::${JSON.stringify(collapse(mine))}`);
}
