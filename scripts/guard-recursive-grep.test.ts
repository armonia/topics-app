// @covers GREP-GUARD-01
import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { recursiveSearchTargets, verdict } from "./guard-recursive-grep"

describe("guard-recursive-grep", () => {
  test("finds the walked folders", () => {
    expect(recursiveSearchTargets("grep -rn foo ~/a /tmp/b", "/x")).toEqual([`${homedir()}/a`, "/tmp/b"])
    expect(recursiveSearchTargets("memrecall foo", "/x")).toEqual([])
    expect(recursiveSearchTargets("grep foo file.txt", "/x")).toEqual([])
  })
  test("refuses a recursive grep on a folder over 1 GB, lets memrecall through", () => {
    const overOneGb = () => 2 * 1024 ** 3
    expect(verdict("/usr/bin/grep -ril foo ~", "/tmp", overOneGb)).toContain("memrecall")
    expect(verdict("/usr/bin/grep -ril foo ~", "/tmp", () => 1024)).toBeNull()
    expect(verdict('memrecall "foo"', "/tmp", overOneGb)).toBeNull()
  })
})
