// Drives Playwright WebKit for `webkit.rs`: one JSON request per line in, one
// JSON answer per line out. Ends, and closes the browser, when stdin closes.
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const load = createRequire(join(process.env.TOPICS_PLAYWRIGHT_DIR, "package.json"));
const contexts = new Map();
let browser = null;
let next = 0;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pageOf = (id) => contexts.get(id).page;

const ops = {
  async launch() {
    browser = await load("playwright-core").webkit.launch({ headless: true });
    browser.on("disconnected", () => send({ gone: true }));
  },
  async newContext({ width, height }) {
    const context = await browser.newContext({ viewport: { width, height } });
    contexts.set(++next, { context, page: null });
    return next;
  },
  async openPage({ context }) {
    const open = contexts.get(context);
    open.page = await open.context.newPage();
  },
  async goto({ context, url, timeout }) {
    await pageOf(context).goto(url, { waitUntil: "domcontentloaded", timeout });
  },
  async screenshot({ context, path, quality }) {
    const format = quality == null ? { type: "png" } : { type: "jpeg", quality };
    await pageOf(context).screenshot({ path, fullPage: false, ...format });
  },
  async innerText({ context }) {
    return pageOf(context).evaluate(() => (document.body ? document.body.innerText : ""));
  },
  async closeContext({ context }) {
    const open = contexts.get(context);
    contexts.delete(context);
    await open?.context.close();
  },
};

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const { id, op, args } = JSON.parse(line);
    try {
      send({ id, value: (await ops[op](args ?? {})) ?? null });
    } catch (error) {
      send({ id, error: String(error?.message ?? error) });
    }
  })
  .on("close", async () => {
    await browser?.close().catch(() => {});
    process.exit(0);
  });
