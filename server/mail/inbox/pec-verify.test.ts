/**
 * @covers MAIL-11 MAIL-12
 * The PEC envelope: a real S/MIME signature made with the openssl binary, a tampered copy, a mismatching daticert, and
 * the whole-address rule on a PEC mailbox, entered through the real wait validation and the real IMAP list.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createImapList } from "../../../scripts/mail-adapters/lib/imap-adapter";
import { verifyPecEnvelope } from "../../../scripts/mail-adapters/pec-verify";
import { mailbox, recordedImap } from "./inbox-test-support";
import { validateNewWait, WaitRefused } from "../waits/store";
import { validateRule } from "../rules/store";
import { RuleRefused } from "../rules/types";

const hasOpenssl = Bun.spawnSync(["openssl", "version"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "pec-verify-"));
const run = (args: string[]) => {
  const out = Bun.spawnSync(["openssl", ...args], { cwd: dir });
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
};
const SENDER = "studio@pec-shared.test";

async function envelope(daticertSender: string): Promise<string> {
  const inner = [
    'Content-Type: multipart/mixed; boundary="B1"', "MIME-Version: 1.0", "",
    "--B1", "Content-Type: message/rfc822", 'Content-Disposition: inline; filename="postacert.eml"', "", "Subject: hello", "", "body", "",
    "--B1", 'Content-Type: text/xml; name="daticert.xml"', 'Content-Disposition: inline; filename="daticert.xml"', "",
    `<?xml version="1.0"?><postacert tipo="posta-certificata"><intestazione><mittente>${daticertSender}</mittente></intestazione></postacert>`, "",
    "--B1--", "",
  ].join("\r\n");
  writeFileSync(join(dir, "inner.txt"), inner);
  run(["smime", "-sign", "-in", "inner.txt", "-signer", "provider.pem", "-inkey", "provider.key", "-out", "signed.eml"]);
  return Bun.file(join(dir, "signed.eml")).text();
}

describe.skipIf(!hasOpenssl)("PEC envelope: signature and daticert", () => {
  let good = "";
  let wrongSender = "";
  beforeAll(async () => {
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "provider.key", "-out", "provider.pem", "-days", "2", "-subj", "/CN=Test Provider",
      "-addext", "keyUsage=digitalSignature", "-addext", "extendedKeyUsage=emailProtection"]);
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.pem", "-days", "2", "-subj", "/CN=Other Provider"]);
    good = await envelope(SENDER);
    wrongSender = await envelope("someone@pec-shared.test");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = (text: string) => new TextEncoder().encode(text);
  const ca = () => join(dir, "provider.pem");

  test("a valid envelope passes and gives the sender of daticert", async () => {
    expect(await verifyPecEnvelope(bytes(good), ca(), SENDER)).toEqual({ ok: true, sender: SENDER });
  });

  test("an altered signed content fails", async () => {
    const verdict = await verifyPecEnvelope(bytes(good.replace("hello", "jello")), ca(), SENDER);
    expect(verdict.ok).toBe(false);
  });

  test("a signature by a provider not in the list fails", async () => {
    const verdict = await verifyPecEnvelope(bytes(good), join(dir, "other.pem"), SENDER);
    expect(verdict.ok).toBe(false);
  });

  test("a valid signature whose daticert names another sender fails", async () => {
    const verdict = await verifyPecEnvelope(bytes(wrongSender), ca(), SENDER);
    expect(verdict).toEqual({ ok: false, why: "daticert.xml names another sender than the envelope" });
  });

  test("through the IMAP list: pec=pass only for the verified envelope", async () => {
    const headers = (uid: number) => [
      `From: "Per conto di: ${SENDER}" <posta-certificata@pec-shared.test>`, `Subject: S${uid}`, `Message-ID: <e${uid}@pec-shared.test>`, "X-Trasporto: posta-certificata",
    ];
    const folder = recordedImap([
      { uid: 1, internalDate: "2026-12-01T09:00:00.000Z", headers: headers(1) },
      { uid: 2, internalDate: "2026-12-01T09:01:00.000Z", headers: headers(2) },
    ]);
    const raws = new Map([[1, bytes(good)], [2, bytes(good.replace("hello", "jello"))]]);
    folder.session.fetchRaw = async (uid) => raws.get(uid)!;
    const list = createImapList(folder.session, { pecAuthserv: "pec.test", pecVerify: (envelopeBytes, sender) => verifyPecEnvelope(envelopeBytes, ca(), sender) });
    const answer = await list({ cursor: null, sinceMs: Date.parse("2026-11-30T00:00:00.000Z"), limit: 10 });
    expect(answer.messages.map((m) => m.authResults)).toEqual(["pec.test; pec=pass header.from=pec-shared.test", null]);
  });
});

describe("a PEC mailbox takes whole addresses only", () => {
  const boxes = [mailbox({ name: "pec", pec: true, rulesEnabled: true }), mailbox({ name: "plain", rulesEnabled: true })];
  const now = new Date("2026-12-01T09:00:00.000Z");
  const wait = (mailboxName: string, from: string) => ({ id: "w", ownerKind: "chat" as const, ownerId: "c", mailbox: mailboxName, from, expiresAt: "2026-12-02T09:00:00.000Z" });

  test("a wait on the shared domain is refused, on the address accepted", () => {
    expect(() => validateNewWait(wait("pec", "pec-shared.test"), boxes, now)).toThrow(WaitRefused);
    expect(() => validateNewWait(wait("pec", "@pec-shared.test"), boxes, now)).toThrow(WaitRefused);
    expect(validateNewWait(wait("pec", SENDER), boxes, now).box.name).toBe("pec");
  });

  test("an ordinary mailbox still takes a domain", () => {
    expect(validateNewWait(wait("plain", "example.test"), boxes, now).box.name).toBe("plain");
  });

  test("a rule on the shared domain is refused", () => {
    const rule = (from: string) => ({ mailbox: "pec", name: "r", condition: { from }, actions: [{ kind: "alert" }] });
    expect(() => validateRule(rule("pec-shared.test"), boxes)).toThrow(RuleRefused);
    expect(validateRule(rule(SENDER), boxes).condition.from).toBe(SENDER);
  });
});
