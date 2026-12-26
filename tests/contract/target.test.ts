/**
 * The harness itself. A run asks for several ports before anything listens on
 * them, and the kernel is free to offer a port it just took back.
 *
 * @covers RUSTSRV-01
 */
import { expect, test } from "bun:test";
import { freeTcpPort } from "./target";

test("a free port is handed out once per run", async () => {
  const ports: number[] = [];
  for (let i = 0; i < 1000; i++) ports.push(await freeTcpPort());
  expect(new Set(ports).size).toBe(ports.length);
});
