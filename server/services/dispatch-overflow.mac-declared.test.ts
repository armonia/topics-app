/**
 * A card that says in its text it needs macOS is held on the Mac: no Linux or Windows node takes it.
 * @covers MACHINE-33
 */
import { describe, expect, it } from "bun:test";
import { namesMacOnlyPaths } from "./dispatch-overflow";

describe("a text that declares a macOS-only need", () => {
  const mac = (text: string, description = "") => namesMacOnlyPaths({ text, description });

  it("is read from the usual phrasings", () => {
    expect(mac("Giro su Mac della card phone_test")).toBe(true);
    expect(mac("Verifica", "serve macOS per il simulatore")).toBe(true);
    expect(mac("Run the suite", "This needs a Mac")).toBe(true);
    expect(mac("Solo su Mac: prova la firma")).toBe(true);
    expect(mac("Build", "macOS-only step: run xcodebuild")).toBe(true);
    expect(mac("Round on the Mac for the phone test")).toBe(true);
  });

  it("leaves ordinary cards alone", () => {
    expect(mac("Fix the login redirect loop", "works on Linux and Windows too")).toBe(false);
    expect(mac("Document how macOS and Linux differ in path handling")).toBe(false);
    expect(mac("Add a mac address field to the form")).toBe(false);
  });
});
