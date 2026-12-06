import { createServer } from "node:http";
export async function startBroker() {
  const s = createServer((q, r) => r.end("ok"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}`, close() { s.close(); } };
}
