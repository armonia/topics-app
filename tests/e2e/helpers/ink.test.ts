import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Page } from "@playwright/test";
import { armInk, readInk } from "./ink";

// The probe runs inside the page; here the page is this process, with just enough DOM for it: one surface that is
// either on screen or not, frames on a timer and one window event.
let onScreen = false;
let gesture: ((ev: { timeStamp: number }) => void) | undefined;
const stubs = {
  window: {
    addEventListener: (_name: string, fn: typeof gesture) => { gesture = fn; },
    removeEventListener: () => {},
  },
  document: {
    querySelectorAll: () => (onScreen ? [{ getBoundingClientRect: () => ({ width: 10, height: 10 }), textContent: "" }] : []),
  },
  getComputedStyle: () => ({ visibility: "visible", opacity: "1" }),
  requestAnimationFrame: (fn: (ts: number) => void) => setTimeout(() => fn(performance.now()), 2),
};
const real = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  onScreen = false;
  gesture = undefined;
  for (const [name, value] of Object.entries(stubs)) {
    real.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
});

afterEach(() => {
  for (const [name, descriptor] of real) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const page = { evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) } as unknown as Page;
const menu = { selector: "[data-testid=menu]", gone: true };

test("closing is measured up to the frame after the surface has left", async () => {
  onScreen = true;
  await armInk(page, "keydown", menu, 2_000);
  const t0 = performance.now();
  gesture!({ timeStamp: t0 });
  setTimeout(() => { onScreen = false; }, 40);
  const sample = await readInk(page);
  expect(sample.ms).toBeGreaterThanOrEqual(35);
});

test("a surface that stays on screen is never reported as closed", async () => {
  onScreen = true;
  await armInk(page, "keydown", menu, 60);
  gesture!({ timeStamp: performance.now() });
  await expect(readInk(page)).rejects.toThrow("never left the screen");
});

test("arming a close with nothing on screen is refused", async () => {
  await expect(armInk(page, "keydown", menu)).rejects.toThrow("nothing to remove");
});
