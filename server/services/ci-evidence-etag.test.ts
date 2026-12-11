import { describe, expect, test } from "bun:test";
import { splitIncluded } from "./ci-evidence";

describe("splitIncluded", () => {
  test("reads status, etag and body of a 200", () => {
    const got = splitIncluded('HTTP/2.0 200 OK\r\nEtag: W/"abc"\r\nX-Ratelimit-Remaining: 10\r\n\r\n{"jobs":[]}');
    expect(got).toEqual({ status: 200, etag: 'W/"abc"', body: '{"jobs":[]}' });
  });
  test("a 304 has no body", () => {
    expect(splitIncluded('HTTP/2.0 304 Not Modified\nEtag: "x"\n\n')).toEqual({ status: 304, etag: '"x"', body: "" });
  });
});
