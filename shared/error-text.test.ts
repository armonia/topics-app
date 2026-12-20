/**
 * @covers TOPIC-PREVIEW-01
 */
import { describe, test, expect } from "bun:test";
import { readableErrorText } from "./error-text";

describe("readableErrorText", () => {
  test("replaces the JSON body of an API error with its sentence", () => {
    const raw = '⚠️ API 429: {"type":"error","error":{"type":"rate_limit_error","message":"All 6 accounts rate limited"}} (retried 27 times)';
    const out = readableErrorText(raw);
    expect(out).toBe("⚠️ API 429: All 6 accounts rate limited (retried 27 times)");
    expect(out).not.toMatch(/[{}"]/);
  });

  test("a body with no sentence, or cut short, never leaks braces", () => {
    expect(readableErrorText('⚠️ API 503: {"ok":false,"status":1}')).toBe("⚠️ API 503: errore del servizio");
    expect(readableErrorText('⚠️ API 429: {"type":"error","error":{"ty')).toBe("⚠️ API 429: errore del servizio");
  });

  test("plain text and a second pass are untouched", () => {
    expect(readableErrorText("Error: CLI exited with code 1")).toBe("Error: CLI exited with code 1");
    const once = readableErrorText('⚠️ API 500: x {"message":"boom"}');
    expect(readableErrorText(once)).toBe(once);
  });

  test("a normal message with inline JSON stays identical", () => {
    for (const t of ['Ho impostato {"theme":"dark"} nel file settings.json.', 'Passa {"message":"ciao"} al webhook.']) {
      expect(readableErrorText(t)).toBe(t);
    }
  });
});
