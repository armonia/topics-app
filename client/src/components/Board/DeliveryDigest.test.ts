/**
 * With a question open, risk and decision are read without opening «Details».
 * @covers KANBAN-161
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DeliveryChange } from "./DeliveryDigest";

const summary = { change: "Change.", risk: "Deleted videos cannot be recovered.", decision: "Delete (recommended)." };
const paint = (asked: boolean) => renderToStaticMarkup(createElement(DeliveryChange, { summary, asked }));

describe("DeliveryChange", () => {
  test("a question keeps risk and decision in view", () => {
    expect(paint(true)).toContain(summary.risk);
    expect(paint(true)).toContain(summary.decision);
  });

  test("a written decision keeps its risk in view, question or not", () => {
    expect(paint(false)).toContain(summary.risk);
    expect(paint(false)).toContain(summary.decision);
  });

  test("with nothing to decide and nothing asked the risk waits under Details", () => {
    const html = renderToStaticMarkup(createElement(DeliveryChange, { summary: { ...summary, decision: null }, asked: false }));
    expect(html).not.toContain(summary.risk);
  });
});
