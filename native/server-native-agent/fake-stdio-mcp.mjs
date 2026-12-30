// An MCP server over stdio for `parity-access.test.ts`: the word it is started with says how it misbehaves.
let buf = "";
process.stdin.setEncoding("utf-8");
const mode = process.argv[2];
process.stdout.write("noise on stdout\n");
process.stdin.on("data", (c) => {
  buf += c; let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (m.id === undefined) continue;
    const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\n");
    if (mode === "refuse") send({ error: { code: -1, message: "no thanks" } });
    else if (m.method === "initialize") send({ result: { capabilities: { tools: {} }, serverInfo: { name: "pipe" } } });
    else if (m.method === "tools/list") send(mode === "nolist" ? { error: { message: "cannot" } } : { result: { tools: [{ name: "env" }, { name: "die" }] } });
    else if (m.params.name === "die") process.exit(3);
    else if (m.params._meta) [{ progress: 1, total: 3, message: "Reading" }, { progress: 0.5, total: 1 }, { progress: 7 }, null].forEach((said, i) => setTimeout(() => said
      ? process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { ...said, progressToken: m.params._meta.progressToken } }) + "\n")
      : send({ result: { content: [{ type: "text", text: "read" }] } }), i * 400));
    else send({ result: { content: [{ type: "text", text: [process.env.FROM_DEF, process.env.GATEWAY_TOKEN ?? "no-token", process.env.USER].join(" ") }] } });
  }
});
