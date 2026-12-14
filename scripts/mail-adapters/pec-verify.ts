/**
 * THE STRONG CHECK OF A PEC ENVELOPE (rule P1, plan step 5).
 *
 * A certified envelope is a `multipart/signed` message: the provider signs the inner part (the original message as
 * `postacert.eml` and the provider's own statement `daticert.xml`) with S/MIME. Reading "Per conto di" off the outer
 * From only trusts a header; this module checks two more things on the whole envelope, in memory, keeping no body:
 *
 *  1. the signature verifies against a file of trusted provider certificates (PEM). The file is the list of the
 *     certified-mail providers published by the national digital agency, fetched by whoever installs the app: the
 *     app ships no list because the list changes;
 *  2. the sender the provider wrote in `daticert.xml` (`<mittente>`) is the one the display name claims.
 *
 * The signature is checked by the `openssl` binary (`smime -verify`), already on every machine this app runs on, so no
 * parser of CMS has to be written or added as a dependency. Nothing is written to disk: the envelope goes in on
 * stdin and the verified inner content comes back on stdout.
 */
export type PecVerdict = { ok: true; sender: string } | { ok: false; why: string };

const MAX_ENVELOPE_BYTES = 40 * 1024 * 1024;
const OPENSSL_TIMEOUT_MS = 20_000;

async function opensslVerify(envelope: Uint8Array, caFile: string): Promise<{ ok: true; content: string } | { ok: false; why: string }> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(["openssl", "smime", "-verify", "-CAfile", caFile, "-partial_chain", "-purpose", "any"], {
      stdin: new Blob([envelope as BlobPart]), stdout: "pipe", stderr: "pipe",
    });
  } catch {
    return { ok: false, why: "openssl is not available to check the signature" };
  }
  const timer = setTimeout(() => child.kill(), OPENSSL_TIMEOUT_MS);
  try {
    const [content, , code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
    return code === 0 ? { ok: true, content } : { ok: false, why: "the S/MIME signature does not verify against the trusted providers" };
  } finally {
    clearTimeout(timer);
  }
}

interface Part { headers: Map<string, string>; body: string }

function splitHead(raw: string): Part {
  const text = raw.replace(/\r\n/g, "\n");
  const at = text.indexOf("\n\n");
  const head = at < 0 ? text : text.slice(0, at);
  const headers = new Map<string, string>();
  for (const line of head.replace(/\n[ \t]+/g, " ").split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0 && !headers.has(line.slice(0, colon).trim().toLowerCase())) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body: at < 0 ? "" : text.slice(at + 2) };
}

function partsOf(content: string): Part[] {
  const top = splitHead(content);
  const boundary = /boundary="?([^";\s]+)"?/i.exec(top.headers.get("content-type") ?? "")?.[1];
  if (!boundary) return [];
  return top.body.split(`--${boundary}`).slice(1).filter((chunk) => !chunk.startsWith("--")).map((chunk) => splitHead(chunk.replace(/^\n/, "")));
}

function decoded(part: Part): string {
  const encoding = (part.headers.get("content-transfer-encoding") ?? "").toLowerCase();
  if (encoding === "base64") return Buffer.from(part.body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (encoding === "quoted-printable") return part.body.replace(/=\n/g, "").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return part.body;
}

/** The `<mittente>` of the provider's `daticert.xml` inside the verified content, lowercased; null when absent. */
export function daticertSender(content: string): string | null {
  const part = partsOf(content).find((p) => /daticert\.xml/i.test(`${p.headers.get("content-type") ?? ""} ${p.headers.get("content-disposition") ?? ""}`));
  if (!part) return null;
  const sender = /<mittente>\s*([^<\s]+)\s*<\/mittente>/i.exec(decoded(part))?.[1];
  return sender ? sender.toLowerCase() : null;
}

/** Does this envelope pass: signed by a trusted provider, and `daticert.xml` names `claimedSender`? */
export async function verifyPecEnvelope(envelope: Uint8Array, caFile: string, claimedSender: string): Promise<PecVerdict> {
  if (!envelope.length || envelope.length > MAX_ENVELOPE_BYTES) return { ok: false, why: "the envelope is empty or too large to check" };
  const signed = await opensslVerify(envelope, caFile);
  if (!signed.ok) return signed;
  const sender = daticertSender(signed.content);
  if (!sender) return { ok: false, why: "the envelope has no daticert.xml sender" };
  if (sender !== claimedSender.trim().toLowerCase()) return { ok: false, why: "daticert.xml names another sender than the envelope" };
  return { ok: true, sender };
}
