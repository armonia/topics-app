// Il client Acme del ponte contro un Acme finto che controlla la firma come `internal-route.ts`.
// La firma qui è riscritta a mano, non importata: se quadra.mjs sbagliasse la stringa canonica, questo test lo vede.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, createHmac } from "node:crypto";
import { makeAcme } from "./quadra.mjs";

const SECRET = "prova-segreto";
const sha = (d) => createHash("sha256").update(d).digest("hex");

// Acme finto: un collegamento solo, whatsapp:39351@s.whatsapp.net → Luca.
async function fakeAcme() {
  const calls = [];
  const seen = new Set();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const h = req.headers;
      const canonical = ["POST", req.url, sha(raw), h["x-quadra-ts"], h["x-quadra-nonce"], sha(h["x-quadra-actor"] ?? "")].join("\n");
      const ok = createHmac("sha256", SECRET).update(canonical).digest("hex") === h["x-quadra-sig"];
      const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const body = JSON.parse(raw || "{}");
      calls.push({ path: req.url, actor: h["x-quadra-actor"], body });
      if (!ok) return send(401, { error: "bad_signature" });
      if (seen.has(h["x-quadra-nonce"])) return send(409, { error: "replay" });
      seen.add(h["x-quadra-nonce"]);
      if (req.url === "/api/internal/agents/delegate-session") {
        if (h["x-quadra-actor"] !== "caller:jarvis") return send(401, { error: "unknown_caller" });
        if (Object.keys(body).sort().join() !== "channel,sender") return send(400, { error: "bad_request" });
        if (body.sender === "39777@s.whatsapp.net") return send(409, { error: "sender_ambiguous" });
        if (body.channel !== "whatsapp" || body.sender !== "39351@s.whatsapp.net") return send(404, { error: "not_linked" });
        return send(200, { token: "tok-luca", expiresAt: Math.floor(Date.now() / 1000) + 600 });
      }
      if (h["x-quadra-actor"] !== "tok-luca") return send(401, { error: "token_bad_signature" });
      if (req.url === "/api/internal/agents/catalog") return send(200, { tools: [{ name: "get_my_shifts" }] });
      if (req.url === "/api/internal/agents/tool") {
        if (Object.keys(body).sort().join() !== "args,tool") return send(400, { error: "bad_request" });
        if (body.tool === "prepare_timeoff_request") return send(200, { ok: true, result: { confirmPath: "/app/conferme/abc123" } });
        return send(200, { ok: true, result: { shifts: [] } });
      }
      send(404, { error: "unknown" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, calls, close: () => { server.closeAllConnections(); server.close(); } };
}

const LUCA_DM = { channel: "whatsapp", sender: "39351@s.whatsapp.net", chatType: "dm" };

test("in privato: catalogo e strumento come la persona del turno, un token solo, mai mostrato", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: LUCA_DM });
  const cat = await handle({ op: "catalog" });
  assert.equal(cat.code, 0, cat.body);
  assert.match(cat.body, /get_my_shifts/);
  const tool = await handle({ op: "tool", name: "get_my_shifts", args: {} });
  assert.equal(tool.code, 0, tool.body);
  assert.equal(q.calls.filter((c) => c.path.endsWith("/delegate-session")).length, 1, "il token si riusa nel turno");
  assert.deepEqual(q.calls[0].body, { channel: "whatsapp", sender: "39351@s.whatsapp.net" }, "il mittente viene dal motore");
  assert.ok(!cat.body.includes("tok-luca") && !tool.body.includes("tok-luca"), "il token non arriva all'ospite");
});

test("l'ospite non sceglie per chi: un campo in più si rifiuta prima di chiamare Acme", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: LUCA_DM });
  for (const extra of [{ sender: "39999@s.whatsapp.net" }, { employeeId: "marco" }, { channel: "discord" }]) {
    const r = await handle({ op: "tool", name: "get_my_shifts", args: {}, ...extra });
    assert.equal(r.code, 2, `rifiutato: ${JSON.stringify(extra)}`);
  }
  assert.equal(q.calls.length, 0, "Acme non è stato chiamato");
});

test("in un gruppo niente dati di Acme: si chiede di scrivere in privato", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: { ...LUCA_DM, chatType: "group" } });
  const r = await handle({ op: "catalog" });
  assert.equal(r.code, 2);
  assert.match(r.body, /privato/);
  assert.equal(q.calls.length, 0);
});

test("numero non collegato: lo dice, senza inventare", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: { ...LUCA_DM, sender: "39000@s.whatsapp.net" } });
  const r = await handle({ op: "catalog" });
  assert.equal(r.code, 1);
  assert.match(r.body, /non ti riconosco/);
  assert.match(r.body, /amministratore/);
  assert.doesNotMatch(r.body, /link|collega|scheda del dipendente/i);
});

test("numero su più schede: l'ospite sa a chi chiedere, senza dettagli da admin", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: { ...LUCA_DM, sender: "39777@s.whatsapp.net" } });
  const r = await handle({ op: "catalog" });
  assert.equal(r.code, 1);
  assert.match(r.body, /più schede/);
  assert.match(r.body, /amministratore/);
});

test("senza segreto o senza indirizzo: non configurato, nessuna chiamata", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  for (const opts of [{ base: q.base, secret: () => null }, { base: "", secret: () => SECRET }]) {
    const r = await makeAcme({ ...opts, turn: LUCA_DM })({ op: "catalog" });
    assert.equal(r.code, 2);
    assert.match(r.body, /non configurato/);
  }
  assert.equal(q.calls.length, 0);
});

test("segreto sbagliato: Acme nega e il ponte lo riporta", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const r = await makeAcme({ base: q.base, secret: () => "altro", turn: LUCA_DM })({ op: "catalog" });
  assert.equal(r.code, 1);
  assert.match(r.body, /401/);
});

test("una scrittura torna come proposta: il ponte dà il link completo per confermare in Acme", async (t) => {
  const q = await fakeAcme();
  t.after(q.close);
  const handle = makeAcme({ base: q.base, secret: () => SECRET, turn: LUCA_DM });
  const r = await handle({ op: "tool", name: "prepare_timeoff_request", args: { from: "2026-11-10" } });
  assert.equal(r.code, 0, r.body);
  assert.ok(r.body.includes(`${q.base}/app/conferme/abc123`), r.body);
  assert.match(r.body, /non ancora fatta/);
});
