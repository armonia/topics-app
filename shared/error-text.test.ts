/**
 * @covers TOPIC-PREVIEW-01
 */
import { describe, test, expect } from "bun:test";
import { readableErrorText } from "./error-text";

describe("readableErrorText", () => {
  test("an API error with a JSON body becomes one Italian sentence", () => {
    const raw = '⚠️ API 429: {"type":"error","error":{"message":"All 6 accounts rate limited"}} (retried 27 times)';
    const out = readableErrorText(raw);
    expect(out).toBe("⚠️ Troppe richieste al servizio: riprova tra poco.");
    expect(out).not.toMatch(/[{}"]/);
  });

  test("the line as the server holds it, without the warning sign, is cleaned too", () => {
    expect(readableErrorText('API 503: {"ok":false}')).toBe("Il servizio non risponde: riprova tra poco.");
    expect(readableErrorText('API 429: {"type":"error","error":{"ty')).toBe("Troppe richieste al servizio: riprova tra poco.");
    expect(readableErrorText('API 401: {"error":"x"}')).toBe("Accesso al servizio non autorizzato.");
    expect(readableErrorText('API 418: {"error":"x"}')).toBe("Il servizio ha risposto con un errore.");
  });

  test("plain text and a second pass are untouched", () => {
    expect(readableErrorText("Error: CLI exited with code 1")).toBe("Error: CLI exited with code 1");
    expect(readableErrorText("API 500: boom")).toBe("API 500: boom");
    const once = readableErrorText('⚠️ API 500: x {"message":"boom"}');
    expect(readableErrorText(once)).toBe(once);
  });

  test("a normal message with inline JSON stays identical", () => {
    for (const t of ['Ho impostato {"theme":"dark"} nel file settings.json.', 'Passa {"message":"ciao"} al webhook.']) {
      expect(readableErrorText(t)).toBe(t);
    }
  });
});
