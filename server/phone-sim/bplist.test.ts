import { describe, expect, test } from "bun:test";
/**
 * @covers PHONETEST-03
 */
import { decodeBinaryPlist, encodeBinaryPlist } from "./bplist";

describe("bplist", () => {
  test("round-trips the shapes of an inspector message", () => {
    const msg = { __selector: "_rpc_forwardSocketData:", __argument: { WIRPageIdentifierKey: 3, ok: true, data: Buffer.from("{}"), name: "é" } };
    const back = decodeBinaryPlist(encodeBinaryPlist(msg)) as typeof msg;
    expect(back.__selector).toBe(msg.__selector);
    expect(back.__argument.WIRPageIdentifierKey).toBe(3);
    expect(back.__argument.ok).toBe(true);
    expect(back.__argument.name).toBe("é");
    expect(Buffer.from(back.__argument.data as Buffer).toString()).toBe("{}");
  });
});
