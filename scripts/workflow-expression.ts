/**
 * A small evaluator of GitHub Actions expressions (the subset ci.yml uses), shared by the tests that
 * evaluate the real `if:` and `runs-on` of the workflows (scripts/ci-pr-jobs.test.ts,
 * scripts/light-placement.merge-lane.test.ts). Contexts are plain objects; `__cancelled` and
 * `__failed` on the context drive the status functions.
 */
export type Value = string | number | boolean | null | Record<string, unknown> | unknown[];
export type Ctx = Record<string, unknown>;

function tokenize(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:(\x27(?:[^\x27]|\x27\x27)*\x27)|(==|!=|&&|\|\||<=|>=|[!()<>,[\].])|(-?\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_-]*))/y;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error(`cannot tokenize at: ${src.slice(i)}`);
    out.push(m[0].trim());
    i = re.lastIndex;
  }
  return out;
}

export const truthy = (v: Value) => !(v === false || v === null || v === 0 || v === "" || v === undefined);
const loose = (v: Value) => (typeof v === "string" ? v.toLowerCase() : v);

export function evaluate(expr: string, ctx: Ctx): Value {
  const src = expr.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "");
  const t = tokenize(src);
  let p = 0;
  const peek = () => t[p];
  const eat = (s?: string) => {
    const v = t[p++];
    if (s !== undefined && v !== s) throw new Error(`expected ${s}, got ${v} in ${src}`);
    return v!;
  };
  const functions: Record<string, (...a: Value[]) => Value> = {
    always: () => true,
    cancelled: () => Boolean(ctx.__cancelled),
    success: () => !ctx.__failed,
    failure: () => Boolean(ctx.__failed),
    contains: (a, b) => (Array.isArray(a) ? a.map((x) => loose(x as Value)).includes(loose(b)) : String(a ?? "").toLowerCase().includes(String(b).toLowerCase())),
    startsWith: (a, b) => String(a ?? "").toLowerCase().startsWith(String(b).toLowerCase()),
    fromJSON: (a) => JSON.parse(String(a)),
    toJSON: (a) => JSON.stringify(a),
    // No file exists in the evaluation: a baseline-missing condition is taken as true.
    hashFiles: () => "",
    format: (f, ...a) => String(f).replace(/\{(\d+)\}/g, (_, n) => String(a[Number(n)] ?? "")),
  };
  const primary = (): Value => {
    const token = eat();
    if (token === "(") {
      const v = or();
      eat(")");
      return post(v);
    }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return post(token.slice(1, -1).replace(/''/g, "'"));
    if (/^-?\d/.test(token)) return Number(token);
    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "null") return null;
    if (peek() === "(") {
      eat("(");
      const args: Value[] = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") eat(",");
      }
      eat(")");
      const fn = functions[token];
      if (!fn) throw new Error(`unknown function ${token}`);
      return post(fn(...args));
    }
    return post((ctx as Record<string, Value>)[token] ?? null);
  };
  const post = (v: Value): Value => {
    for (;;) {
      if (peek() === ".") {
        eat(".");
        const k = eat();
        v = k === "*" ? v : v && typeof v === "object" ? ((v as Record<string, Value>)[k] ?? null) : null;
      } else if (peek() === "[") {
        eat("[");
        const k = or();
        eat("]");
        v = v && typeof v === "object" ? ((v as Record<string, Value>)[String(k)] ?? null) : null;
      } else return v;
    }
  };
  const comparison = (): Value => {
    let l = primary();
    while (peek() === "==" || peek() === "!=") {
      const op = eat();
      const r = primary();
      // GitHub casts null and '' alike (both 0): the output of a step that never ran equals ''.
      const same = (l === null && r === "") || (l === "" && r === null) || loose(l) === loose(r);
      l = op === "==" ? same : !same;
    }
    return l;
  };
  const and = (): Value => {
    let l = comparison();
    while (peek() === "&&") {
      eat();
      const r = comparison();
      l = truthy(l) ? r : l;
    }
    return l;
  };
  const or = (): Value => {
    let l = and();
    while (peek() === "||") {
      eat();
      const r = and();
      l = truthy(l) ? l : r;
    }
    return l;
  };
  const v = or();
  if (p !== t.length) throw new Error(`trailing tokens in ${src}: ${t.slice(p).join(" ")}`);
  return v;
}
