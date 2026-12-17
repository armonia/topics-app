/** @covers MACHINE-41 */
import { describe, expect, test } from "bun:test";
import { cString, parseNetstatIbn, parseProcIo, parseProcNetDev, parseProcStatCpuTicks, parseVmRssKB, procReader } from "./proc-resources";

describe("Linux /proc parsers", () => {
  test("utime + stime are read after the last parenthesis, whatever the name holds", () => {
    const stat = "4242 (bun (turn) host) S 1 4242 4242 0 -1 4194560 1234 0 0 0 150 25 0 0 20 0 7 0 99 0 0";
    expect(parseProcStatCpuTicks(stat)).toBe(175);
    expect(parseProcStatCpuTicks("garbage")).toBeNull();
  });

  test("io bytes and resident memory", () => {
    expect(parseProcIo("rchar: 9\nwchar: 9\nsyscr: 1\nsyscw: 1\nread_bytes: 4096\nwrite_bytes: 8192\ncancelled_write_bytes: 0\n")).toEqual({ read: 4096, write: 8192 });
    expect(parseProcIo("rchar: 9\n")).toBeNull();
    expect(parseVmRssKB("Name:\tbun\nVmRSS:\t   45512 kB\n")).toBe(45512);
    expect(parseVmRssKB("Name:\tkthreadd\n")).toBeNull();
  });

  test("network counters skip loopback", () => {
    const dev = [
      "Inter-|   Receive                                                |  Transmit",
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
      "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0",
      "  eth0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0",
      "  wlan0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0",
    ].join("\n");
    expect(parseProcNetDev(dev)).toEqual({ rxBytes: 5100, txBytes: 7200 });
    expect(parseProcNetDev("    lo: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0")).toBeNull();
  });
});

describe("macOS netstat -ibn", () => {
  test("one Link row per interface, counters read from the end, loopback out", () => {
    const text = [
      "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
      "lo0        16384 <Link#1>                        100     0      9000      100     0      9000     0",
      "en0        1500  <Link#11>   aa:bb:cc:dd:ee:ff   2000     0    300000     1500     0     40000     0",
      "en0        1500  192.168.1     192.168.1.10      2000     -    300000     1500     -     40000     -",
      "utun0      1380  <Link#20>                          5     0       500        6     0       600     0",
    ].join("\n");
    expect(parseNetstatIbn(text)).toEqual({ rxBytes: 300500, txBytes: 40600 });
  });
});

describe("the platform reader", () => {
  test("a C string stops at the NUL", () => {
    const b = new Uint8Array(16);
    b.set(new TextEncoder().encode("/tmp/wt"), 4);
    expect(cString(b, 4, 12)).toBe("/tmp/wt");
  });

  test.if(process.platform === "linux")("reads this very process on Linux", () => {
    const r = procReader().read(process.pid);
    expect(r.cwd).toBe(process.cwd());
    expect(r.memKB).toBeGreaterThan(0);
    expect(r.cpuNs).toBeGreaterThan(0);
    expect(r.name).toBeTruthy();
  });

  test("a pid that does not exist reads empty, never throws", () => {
    const r = procReader().read(2 ** 22 + 17);
    expect(r.memKB).toBeNull();
    expect(r.cwd).toBeNull();
  });
});
