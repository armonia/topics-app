# Surrogate-safe truncation

Tool results, tool arguments and recovered user words were cut with
`String.slice` at a UTF-16 unit count, which could split an emoji pair and
leave a lone surrogate in the request body. The API rejected it as invalid
JSON. The cuts now back off to a code point boundary (`headUnits`, `tailUnits`
in `server/lib/code-points.ts`).
