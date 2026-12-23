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

  test("without a question the risk waits under Details", () => {
    expect(paint(false)).not.toContain(summary.risk);
    expect(paint(false)).toContain(summary.decision);
  });
});
