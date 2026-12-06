// Jarvis in Acme per conto di chi scrive (change quadra `jarvis-agisce-come-persona`, T3).
// Vive nel ponte, fuori dal muro: il segreto del caller e il token della persona non entrano mai nel sandbox.
// Il mittente lo fissa il motore all'avvio del ponte (JARVIS_TURN_SENDER): l'ospite chiede uno strumento, non per chi.
import { createHash, createHmac, randomBytes } from "node:crypto";

const CALLER = "jarvis";
// il token vale 600 s: lo si rinnova un po' prima, così una chiamata non parte con un token che scade per strada
const RENEW_MARGIN_S = 30;
const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// La stessa stringa di `canonicalCall` in quadra/src/lib/agents/call-signature.ts.
export function signCall(secret, { method, path, body, ts, nonce, actor }) {
  const canonical = [method.toUpperCase(), path, sha256(body), ts, nonce, sha256(actor)].join("\n");
  return {
    "x-quadra-ts": ts,
    "x-quadra-nonce": nonce,
    "x-quadra-actor": actor,
    "x-quadra-sig": createHmac("sha256", secret).update(canonical).digest("hex"),
  };
}

const out = (code, body) => ({ code, body: body.endsWith("\n") ? body : body + "\n" });

/**
 * turn: { channel, sender, chatType } dal motore. secret(): il segreto del caller o null. base: l'indirizzo di Acme.
 * Restituisce handle(req) → { code, body }: code è l'uscita dello shim (0 ok, 1 Acme ha detto no, 2 uso sbagliato).
 */
export function makeAcme({ base, secret, turn, nowMs = () => Date.now(), fetchFn = fetch }) {
  let session = null; // { token, exp } della persona di QUESTO turno: il ponte vive quanto il turno

  async function call(path, payload, actor, key) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(nowMs() / 1000));
    const nonce = randomBytes(18).toString("base64url");
    const res = await fetchFn(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json", ...signCall(key, { method: "POST", path, body, ts, nonce, actor }) },
      body,
    });
    let data = null;
    try { data = await res.json(); } catch { /* corpo non JSON: resta null */ }
    return { status: res.status, data };
  }

  async function token(key) {
    if (session && session.exp - RENEW_MARGIN_S > nowMs() / 1000) return { ok: true, token: session.token };
    const r = await call("/api/internal/agents/delegate-session", { channel: turn.channel, sender: turn.sender }, `caller:${CALLER}`, key);
    if (r.status !== 200 || typeof r.data?.token !== "string") return { ok: false, status: r.status, error: r.data?.error ?? "risposta inattesa" };
    session = { token: r.data.token, exp: Number(r.data.expiresAt) || 0 };
    return { ok: true, token: session.token };
  }

  return async function handle(req) {
    // Scelta 3 della change: i dati di una persona non si leggono in un gruppo. In gruppo si risponde «scrivimi in privato».
    if (turn.chatType !== "dm") return out(2, "quadra: i dati di Acme solo in privato. Rispondi alla persona di scriverti in privato.");
    if (!turn.sender || !turn.channel) return out(2, "quadra: turno senza mittente");
    if (!base) return out(2, "quadra: non configurato su questo Mac (manca JARVIS_QUADRA_URL)");
    const key = secret();
    if (!key) return out(2, "quadra: non configurato su questo Mac (manca il segreto nel Portachiavi)");

    // L'ospite manda solo op, nome e argomenti: qualunque altro campo (sender, employeeId…) è un tentativo e si rifiuta.
    const fields = Object.keys(req ?? {});
    if (fields.some((f) => !["op", "name", "args"].includes(f))) return out(2, `quadra: campo non ammesso (${fields.join(", ")})`);
    if (req.op !== "catalog" && req.op !== "tool") return out(2, "quadra: uso `quadra catalogo` oppure `quadra <strumento> [json]`");
    if (req.op === "tool" && !NAME_RE.test(req.name ?? "")) return out(2, "quadra: nome di strumento non valido");
    if (req.op === "tool" && (req.args === null || typeof req.args !== "object" || Array.isArray(req.args))) return out(2, "quadra: gli argomenti sono un oggetto JSON");

    const t = await token(key);
    if (!t.ok) {
      if (t.status === 404 || t.error === "not_linked") return out(1, "quadra: non ti riconosco: questo numero non risulta in Acme. Chiedi all'amministratore della tua azienda di aggiungerlo alla tua scheda, poi riscrivimi.");
      if (t.error === "sender_ambiguous") return out(1, "quadra: non riesco a capire chi sei: questo numero risulta su più schede in Acme. Chiedi all'amministratore della tua azienda di sistemarlo, poi riscrivimi.");
      return out(1, `quadra: accesso negato (${t.status} ${t.error})`);
    }
    const r = req.op === "catalog"
      ? await call("/api/internal/agents/catalog", {}, t.token, key)
      : await call("/api/internal/agents/tool", { tool: req.name, args: req.args }, t.token, key);
    // un token rifiutato a metà (revoca): non lo si riusa
    if (r.status === 401 || r.status === 403) session = null;
    if (r.status !== 200) return out(1, `quadra: ${r.status} ${r.data?.error ?? ""}`.trim());
    // Una scrittura torna come proposta da confermare in Acme: dal canale non si conferma, si dà il link completo.
    const confirmPath = r.data?.result?.confirmPath;
    if (typeof confirmPath === "string" && confirmPath.startsWith("/app/conferme/")) {
      r.data.result.confirmUrl = new URL(confirmPath, base).toString();
      r.data.note = "Proposta, non ancora fatta: manda alla persona confirmUrl, la conferma la dà lei in Acme.";
    }
    return out(0, JSON.stringify(r.data, null, 2));
  };
}
