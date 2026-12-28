// Holds the Rust engine against Bun's BrowserService on the same page, with the
// same Chromium. From the repository root, after `cargo build --release --example probe`:
//   CHROMIUM_PATH=… bun native/server-browser/parity/compare.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const state = mkdtempSync(join(tmpdir(), "browser-parity-"));
process.env.DATA_DIR = join(state, "bun", "data");
process.env.APP_DATA_DIR = join(state, "bun", "app");
process.env.TOPICS_BROWSER_SWEEP = "0";

const { createBrowserService } = await import("../../../server/browser-service");
const { snapshotPage, actByRefOnPage, getTextOnPage, extractFieldsOnPage, evalOnPage } = await import("../../../server/browser-snapshot");

const html = readFileSync(join(import.meta.dir, "page.html"), "utf8");
const server = Bun.serve({
  port: 0,
  fetch: (req) => new URL(req.url).pathname === "/page.html"
    ? new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    : new Response(new URL(req.url).pathname === "/empty" ? "" : "no", { status: 404 }),
});
const url = `http://127.0.0.1:${server.port}/page.html`;

const service = await createBrowserService({ chromiumPath: process.env.CHROMIUM_PATH, cdpPort: 19555 });
const probe = Bun.spawn([join(root, "native/server-browser/target/release/examples/probe"), join(state, "rust")], {
  stdin: "pipe", stdout: "pipe", stderr: "inherit",
});
const lines = (async function* () {
  let buffer = "";
  for await (const chunk of probe.stdout) {
    buffer += new TextDecoder().decode(chunk);
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) { yield buffer.slice(0, at); buffer = buffer.slice(at + 1); }
  }
})();
async function rust(command: Record<string, unknown>): Promise<any> {
  probe.stdin.write(`${JSON.stringify({ id: "p", ...command })}\n`);
  probe.stdin.flush();
  const answer = JSON.parse((await lines.next()).value as string);
  if ("error" in answer) throw new Error(answer.error);
  return answer.ok;
}

const page = async () => (await service.getOrCreate("p")).page;
const bunOps: Record<string, (c: any) => Promise<unknown>> = {
  navigate: (c) => service.navigate("p", c.url, { timeoutMs: c.timeout }),
  snapshot: async () => snapshotPage(await page()),
  aria: () => service.accessibilitySnapshot("p"),
  observe: () => service.extractIndexedElements("p"),
  getText: async (c) => getTextOnPage(await page(), c.ref),
  extract: async (c) => extractFieldsOnPage(await page(), c.fields),
  eval: async (c) => evalOnPage(await page(), c.expression),
  describe: (c) => service.describeElementAtPoint("p", { x: c.x, y: c.y }, { screenshot: false }),
  resolve: (c) => service.resolveElementAtPoint("p", { x: c.x, y: c.y }),
  focused: () => service.describeFocusedField("p"),
  click: (c) => service.click("p", c.x, c.y),
  clickSelector: (c) => service.clickSelector("p", c.selector),
  fillSelector: (c) => service.fillSelector("p", c.selector, c.value),
  type: (c) => service.type("p", c.text),
  press: (c) => service.keypress("p", c.key),
  act: async (c) => actByRefOnPage(await page(), c.ref, c.action, { text: c.text, value: c.value, key: c.key }),
  back: () => service.goBack("p"),
  resize: (c) => service.resize("p", c.width, c.height, c.dsf),
  console: async () => service.getConsoleMessages("p").map((m) => [m.level, m.text]),
  dialog: async () => { const d = service.getLastDialog("p"); return d && [d.type, d.message, d.handled]; },
  exportState: async () => (await service.getOrCreate("p")).context.storageState({ indexedDB: true }),
  siteData: async () => service.siteDataRecords("p"),
};

let same = 0;
const differences: string[] = [];
/** Cookie expiry is a wall-clock instant: not comparable between two runs. */
const steady = (v: unknown) => JSON.stringify(v ?? null).replace(/"expires":[\d.]+/g, '"expires":N');
async function step(label: string, command: Record<string, unknown> & { op: string }, compare = true) {
  const outcome = async (run: () => Promise<unknown>) => {
    try { return { ok: (await run()) ?? null }; }
    catch (e) { return { error: String((e as Error).message).split("\n")[0]! }; }
  };
  const a = await outcome(() => bunOps[command.op]!(command));
  const b = await outcome(() => rust(command));
  if (!compare) return;
  if (steady(a) === steady(b)) { same++; console.log(`same  ${label}`); }
  else { differences.push(label); console.log(`DIFF  ${label}\n  bun : ${steady(a).slice(0, 1500)}\n  rust: ${steady(b).slice(0, 1500)}`); }
}

await step("navigate", { op: "navigate", url });
await Bun.sleep(500);
await step("snapshot", { op: "snapshot" });
await step("aria snapshot", { op: "aria" });
await step("observe walker", { op: "observe" });
await step("page text", { op: "getText" });
await step("extract fields", { op: "extract", fields: { h: "h1", items: { selector: ".item", all: true }, link: { selector: "nav a", attr: "href" }, none: "#nope" } });
await step("eval expression", { op: "eval", expression: "[innerWidth, innerHeight, devicePixelRatio, navigator.userAgent, navigator.webdriver, matchMedia('(hover: hover)').matches]" });
await step("eval statements", { op: "eval", expression: "const a = 2; return a * 3" });
await step("eval undefined", { op: "eval", expression: "void 0" });
await step("eval long string", { op: "eval", expression: "'x'.repeat(9000)" });
await step("eval throw", { op: "eval", expression: "(() => { throw new Error('nope') })()" });
await step("describe element", { op: "describe", x: 30, y: 30 });
await step("resolve element", { op: "resolve", x: 30, y: 30 });
await step("ref click", { op: "act", ref: 12, action: "click" });
await step("click by selector", { op: "clickSelector", selector: "#go" });
await step("click by text selector", { op: "clickSelector", selector: "text=Go" });
await step("status after clicks", { op: "getText" });
await step("fill by selector", { op: "fillSelector", selector: "#name", value: "Ada è 😀" });
await step("focused field", { op: "focused" });
await step("type", { op: "type", text: " Lovelace!" });
await step("press combo", { op: "press", key: "Control+A" });
await step("press backspace", { op: "press", key: "Backspace" });
await step("unknown key", { op: "press", key: "Nope" });
await step("type after clear", { op: "type", text: "Grace" });
await step("snapshot after typing", { op: "snapshot" });
for (const [label, c] of Object.entries({
  "ref type": { ref: 3, action: "type", text: "typed" },
  "ref fill email": { ref: 4, action: "fill", text: "z@y.it" },
  "ref check": { ref: 6, action: "check" },
  "ref hover": { ref: 1, action: "hover" },
  "ref stale": { ref: 999, action: "click" },
})) await step(label, { op: "act", ...c });
await step("ref select", { op: "eval", expression: "document.querySelector('#sel').setAttribute('data-topics-ref','50')" });
await step("select option by label", { op: "act", ref: 50, action: "select", value: "Green" });
await step("snapshot after acting", { op: "snapshot" });
await step("selector missing", { op: "fillSelector", selector: "#does-not-exist", value: "x" });
await step("alert", { op: "clickSelector", selector: "#alert" });
await Bun.sleep(300);
await step("dialog recorded", { op: "dialog" });
await step("console", { op: "console" });
await step("export storage state", { op: "exportState" });
await step("site data", { op: "siteData" });
await step("resize", { op: "resize", width: 800, height: 600 });
await step("snapshot after resize", { op: "snapshot" });
await step("refused scheme", { op: "navigate", url: "file:///etc/hosts" });
await step("refused connection", { op: "navigate", url: "http://127.0.0.1:1/" });
// Let the error page of the refused load commit: until then it interrupts the next goto.
await Bun.sleep(1000);
await step("navigate 404 with a body", { op: "navigate", url: url.replace("page.html", "gone") });
await step("navigate 404 empty", { op: "navigate", url: url.replace("page.html", "empty") });
await Bun.sleep(1000);
await step("navigate again", { op: "navigate", url });
await step("same document", { op: "navigate", url: `${url}#a` });
await step("go back", { op: "back" });

// ── Frames: rate, bytes, first frame and click-to-frame latency of the same page ──
const WINDOW = 4000;
const CLICKS = 50;
const ROUNDS = 6;
await step("animate", { op: "eval", expression: "document.body.classList.remove('still')" });

async function bunCast(clicks: boolean) {
  const started = performance.now();
  let frames = 0, bytes = 0, first = 0;
  let next: (() => void) | null = null;
  const onFrame = (data: string) => {
    first ||= performance.now() - started;
    frames++; bytes += data.length;
    next?.();
  };
  await service.startScreencast("p", onFrame);
  const samples: number[] = [];
  if (!clicks) await Bun.sleep(WINDOW);
  else {
    await Bun.sleep(300);
    for (let i = 0; i < CLICKS; i++) {
      // Random phase against the 33 ms frame cadence.
      await Bun.sleep(20 + Math.random() * 67);
      const at = performance.now();
      const frame = new Promise<void>((r) => { next = r; });
      await service.dispatchInput("p", "click", { x: 200, y: 200 });
      await frame;
      samples.push(performance.now() - at);
    }
  }
  await service.stopScreencast("p", onFrame);
  return { frames, bytes, firstFrameMs: first, samples };
}
const rustCast = async (clicks: boolean) =>
  clicks ? { samples: (await rust({ op: "latency", clicks: CLICKS })) as number[] } : rust({ op: "cast", ms: WINDOW });

await rust({ op: "navigate", url });
await rust({ op: "resize", width: 800, height: 600 });
await rust({ op: "eval", expression: "document.body.classList.remove('still')" });
const percentile = (all: number[], q: number) => [...all].sort((a, b) => a - b)[Math.ceil(q * (all.length - 1))] ?? 0;
// Alternate the two so a busy moment of the machine does not land on one side.
const totals = { bun: { frames: 0, bytes: 0, first: [] as number[], samples: [] as number[] }, rust: { frames: 0, bytes: 0, first: [] as number[], samples: [] as number[] } };
for (let round = 0; round < ROUNDS; round++) {
  for (const [name, cast] of [["bun", bunCast], ["rust", rustCast]] as const) {
    const flow: any = await cast(false);
    const input: any = await cast(true);
    totals[name].frames += flow.frames;
    totals[name].bytes += flow.bytes;
    totals[name].first.push(flow.firstFrameMs);
    totals[name].samples.push(...input.samples);
  }
}
for (const [name, t] of Object.entries(totals)) {
  const seconds = (ROUNDS * WINDOW) / 1000;
  console.log(`frames ${name.padEnd(4)}: ${(t.frames / seconds).toFixed(1)} fps, ${((t.bytes * 8) / 1000 / seconds).toFixed(0)} kbps, ${(t.bytes / t.frames / 1024).toFixed(2)} KiB/frame, first ${percentile(t.first, 0.5).toFixed(0)} ms, click-to-frame p50 ${percentile(t.samples, 0.5).toFixed(1)} ms p95 ${percentile(t.samples, 0.95).toFixed(1)} ms (${t.samples.length} clicks)`);
}
await service.destroyContext("p");

await service.close();
probe.stdin.end();
await probe.exited;
server.stop(true);
rmSync(state, { recursive: true, force: true });
console.log(`\n${same} same, ${differences.length} different${differences.length ? `: ${differences.join(", ")}` : ""}`);
process.exit(differences.length ? 1 : 0);
