/** @covers BUNDLE-TOAST-03 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIGS, scan, scanConfig, sources } from "./check-lazy-parts";

const ROOT = resolve(import.meta.dir, "../..");
const problems = (text: string) => scan("client/src/Any.tsx", text).map((h) => `${h.line} ${h.problem.slice(0, h.problem.indexOf(":"))}`);

describe("check:lazy-parts", () => {
  test("a path written in the import is seen by Vite, whole or from a folder", () => {
    expect(problems(`const A = lazy(() => import('./Panel'));\nconst b = await import("../x/Row");`)).toEqual([]);
    expect(problems("const words = (lang: string) => import(`./words/${lang}.ts`);")).toEqual([]);
  });

  test("an address worked out while the app runs goes around the door, and so does one Vite is told to skip", () => {
    expect(problems("const load = (url: string) =>\n  import(url);")).toEqual(["2 import(url)"]);
    expect(problems("const any = (name: string) => import(`${name}.js`);")).toEqual(["1 import(`${name}.js`)"]);
    expect(problems("await import(/* @vite-ignore */ './Panel');")).toEqual(["1 import('./Panel')"]);
  });

  test("a type is not a part, nor is an import named in a comment", () => {
    expect(problems("let a: import('./types').A;\n// once: import(url)\nconst b = 1;")).toEqual([]);
  });

  test("React's lazy is known by one spelling, and only that one is renewed by the build", () => {
    expect(problems("import { lazy, Suspense } from 'react';\nconst A = lazy(() => import('./A'));")).toEqual([]);
    expect(problems("import React, { lazy } from 'react';\nconst A = lazy(() => import('./A'));")).toEqual([]);
    expect(problems("import * as React from 'react';\nconst A = React.lazy(() => import('./A'));")).toEqual(["2 React.lazy"]);
    expect(problems("import { lazy as later } from 'react';")).toEqual(["1 lazy as later"]);
    expect(problems("import { lazy as later } from './words';")).toEqual([]);
  });

  test("the door is hung in the build, not only written", () => {
    expect(scanConfig("client/any.config.ts", "function partDoor() {}\nexport default { plugins: [react(), partDoor()] }")).toEqual([]);
    expect(scanConfig("client/any.config.ts", "function partDoor() {}\nexport default { plugins: [react()] }").map((h) => h.line)).toEqual([2]);
  });

  test("the repository has none", () => {
    expect(sources().flatMap(({ file, text }) => scan(file, text))).toEqual([]);
    expect(CONFIGS.flatMap((file) => scanConfig(file, readFileSync(join(ROOT, file), "utf8")))).toEqual([]);
  });
});
