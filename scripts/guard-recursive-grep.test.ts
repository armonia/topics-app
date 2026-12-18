// @covers GREP-GUARD-01
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { LIMIT_BYTES, recursiveSearchTargets, sizeBytes, verdict } from "./guard-recursive-grep"

describe("guard-recursive-grep", () => {
  test("finds the walked folders", () => {
    expect(recursiveSearchTargets("grep -rn foo ~/a /tmp/b", "/x")).toEqual([`${homedir()}/a`, "/tmp/b"])
    expect(recursiveSearchTargets("memrecall foo", "/x")).toEqual([])
    expect(recursiveSearchTargets("grep foo file.txt", "/x")).toEqual([])
  })
  test("refuses a recursive grep on a folder over 1 GB, lets memrecall through", () => {
    // Sizes are faked: the real home of a fresh CI runner is well under 1 GB.
    const measured: string[] = []
    const huge = (dir: string) => (measured.push(dir), LIMIT_BYTES + 1)
    expect(verdict("/usr/bin/grep -ril foo ~", "/tmp", huge)).toContain("memrecall")
    expect(measured).toEqual([homedir()])
    expect(verdict('memrecall "foo"', "/tmp", huge)).toBeNull()
  })
  test("lets a recursive grep through on a folder at or under 1 GB", () => {
    expect(verdict("grep -r foo ~", "/tmp", () => LIMIT_BYTES)).toBeNull()
    expect(verdict("grep -r foo ~", "/tmp", () => 0)).toBeNull()
  })
  test("measures a real folder with du", () => {
    const dir = mkdtempSync(join(tmpdir(), "grep-guard-"))
    try {
      writeFileSync(join(dir, "a.bin"), Buffer.alloc(256 * 1024, 1))
      const size = sizeBytes(dir)
      expect(size).toBeGreaterThanOrEqual(256 * 1024)
      expect(size).toBeLessThan(LIMIT_BYTES)
      expect(verdict(`grep -r foo ${dir}`, "/tmp")).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
