/**
 * A shell command read as words and operators, with quotes, substitutions,
 * redirections and heredocs told apart: what the live checkout guard needs, no
 * more. Rust twin: `lex` in `native/turn-host/src/live_checkout.rs`.
 *
 * `lexShell` is self-contained ON PURPOSE: the hook script carries its source
 * text (see `live-checkout-branch-guard.ts`).
 */

export type ShellPart =
  | { kind: "lit"; text: string; quoted: boolean }
  | { kind: "var"; name: string }
  | { kind: "sub"; tokens: ShellToken[]; text: string }
  /** An expansion nothing here can know. */
  | { kind: "odd"; text: string; subs: ShellToken[][] };

export type ShellToken =
  | { kind: "op"; op: string }
  | { kind: "word"; parts: ShellPart[] }
  /** The word after `>`, `<` and the like. */
  | { kind: "target"; parts: ShellPart[] }
  | { kind: "here"; parts: ShellPart[] }
  | { kind: "doc"; body: string; subs: ShellToken[][] };

export function lexShell(source: string): ShellToken[] {
  // What opens a variable. Inside, because a compiled server copies this function's text alone into the hook script.
  const SIGIL = "$";
  const read = (src: string, from: number, closer: string, depth: number): { tokens: ShellToken[]; end: number } => {
    let i = from;
    const tokens: ShellToken[] = [];
    let parts: ShellPart[] | null = null;
    let redirect = "";
    let stripTabs = false;
    let parens = 0;
    const pending: { delimiter: string; tabs: boolean; expand: boolean; token: { kind: "doc"; body: string; subs: ShellToken[][] } }[] = [];
    const add = (part: ShellPart) => { (parts ??= []).push(part); };
    const lit = (text: string, quoted: boolean) => {
      const last = parts?.[parts.length - 1];
      if (last?.kind === "lit" && last.quoted === quoted) last.text += text;
      else add({ kind: "lit", text, quoted });
    };
    const flush = () => {
      if (parts === null) return;
      if (redirect === "doc") {
        const token = { kind: "doc" as const, body: "", subs: [] as ShellToken[][] };
        const delimiter = parts.map((p) => (p.kind === "lit" ? p.text : p.kind === "var" ? SIGIL + p.name : "")).join("");
        pending.push({ delimiter, tabs: stripTabs, expand: !parts.some((p) => p.kind === "lit" && p.quoted), token });
        tokens.push(token);
      } else {
        tokens.push({ kind: redirect === "target" ? "target" : redirect === "here" ? "here" : "word", parts });
      }
      parts = null;
      redirect = "";
    };
    const nested = (start: number, end: string) => {
      // Deeper than any real command: left unread, so the caller doubts it.
      if (depth > 24) return { tokens: [] as ShellToken[], end: src.length };
      return read(src, start, end, depth + 1);
    };
    const substitution = (start: number, open: number, end: string) => {
      const inner = nested(open, end);
      add({ kind: "sub", tokens: inner.tokens, text: src.slice(start, inner.end) });
      i = inner.end;
    };
    const substitutionsIn = (text: string): ShellToken[][] => {
      const out: ShellToken[][] = [];
      for (let at = 0; at < text.length && depth <= 24; at++) {
        if (text[at] === "\\") { at++; continue; }
        const open = text.startsWith("$(", at) && text[at + 2] !== "(" ? 2 : text[at] === "`" ? 1 : 0;
        if (!open) continue;
        const inner = read(text, at + open, open === 2 ? ")" : "`", depth + 1);
        out.push(inner.tokens);
        at = inner.end - 1;
      }
      return out;
    };
    const dollar = (quoted: boolean) => {
      const next = src[i + 1] ?? "";
      if (next === "(" && src[i + 2] !== "(") return substitution(i, i + 2, ")");
      if (next === "(" || next === "{") {
        const [open, close] = next === "(" ? ["(", ")"] : ["{", "}"];
        let level = 0;
        let end = i + 1;
        for (; end < src.length; end++) {
          if (src[end] === open) level++;
          else if (src[end] === close && --level === 0) break;
        }
        const text = src.slice(i, end + 1);
        const inner = src.slice(i + 2, end);
        if (next === "{" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) add({ kind: "var", name: inner });
        else add({ kind: "odd", text, subs: substitutionsIn(inner) });
        i = end + 1;
        return;
      }
      const name = src.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (name) { add({ kind: "var", name }); i += name.length + 1; return; }
      if (next === "$") { lit("0", quoted); i += 2; return; }
      if (!quoted && next === "'") {
        let end = i + 2;
        while (end < src.length && src[end] !== "'") end += src[end] === "\\" ? 2 : 1;
        add({ kind: "odd", text: src.slice(i, end + 1), subs: [] });
        i = end + 1;
        return;
      }
      if (!quoted && next === '"') { i += 1; return; }
      if (/^[0-9@*#?!-]$/.test(next)) { add({ kind: "odd", text: SIGIL + next, subs: [] }); i += 2; return; }
      lit("$", quoted);
      i += 1;
    };
    const readBodies = () => {
      for (const doc of pending.splice(0)) {
        const kept: string[] = [];
        while (i < src.length) {
          const stop = src.indexOf("\n", i);
          const line = src.slice(i, stop < 0 ? src.length : stop);
          i = stop < 0 ? src.length : stop + 1;
          if ((doc.tabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "") === doc.delimiter) break;
          kept.push(line);
        }
        doc.token.body = kept.join("\n");
        if (doc.expand) doc.token.subs = substitutionsIn(doc.token.body);
      }
    };

    while (i < src.length) {
      const c = src[i]!;
      if (closer && c === closer && (c !== ")" || parens === 0)) {
        flush();
        return { tokens, end: i + 1 };
      }
      if (c === "\\") {
        if (src[i + 1] !== "\n") lit(src[i + 1] ?? "", true);
        i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1);
        lit(src.slice(i + 1, end < 0 ? src.length : end), true);
        i = end < 0 ? src.length : end + 1;
      } else if (c === '"') {
        i++;
        lit("", true);
        while (i < src.length && src[i] !== '"') {
          const d = src[i]!;
          if (d === "\\" && "$`\"\\\n".includes(src[i + 1] ?? " ")) {
            if (src[i + 1] !== "\n") lit(src[i + 1]!, true);
            i += 2;
          } else if (d === "$") dollar(true);
          else if (d === "`") substitution(i, i + 1, "`");
          else { lit(d, true); i++; }
        }
        i++;
      } else if (c === "$") {
        dollar(false);
      } else if (c === "`") {
        substitution(i, i + 1, "`");
      } else if (c === " " || c === "\t" || c === "\r" || c === "\ufeff") {
        // The byte order mark is no blank to bash; reading it as one only refuses more.
        flush();
        i++;
      } else if (c === "#" && parts === null) {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "\n") {
        flush();
        i++;
        readBodies();
        tokens.push({ kind: "op", op: "\n" });
      } else if ((c === "<" || c === ">") && src[i + 1] === "(") {
        substitution(i, i + 2, ")");
      } else if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
        // `2>file`: the digits name a descriptor, they are no word.
        const only = parts as ShellPart[] | null;
        if (only?.length === 1 && only[0]!.kind === "lit" && /^[0-9]+$/.test(only[0]!.text)) parts = null;
        flush();
        if (src.startsWith("<<<", i)) { redirect = "here"; i += 3; }
        else if (src.startsWith("<<", i)) {
          redirect = "doc";
          stripTabs = src[i + 2] === "-";
          i += stripTabs ? 3 : 2;
        } else {
          redirect = "target";
          i++;
          while (src[i] === ">" || src[i] === "&" || src[i] === "|") i++;
        }
      } else if (";&|()".includes(c)) {
        flush();
        const two = src.slice(i, i + 2);
        const op = two === "&&" || two === "||" || two === ";;" || two === "|&" ? two : c;
        if (op === "(") parens++;
        if (op === ")") parens--;
        tokens.push({ kind: "op", op });
        i += op.length;
      } else {
        lit(c, false);
        i++;
      }
    }
    flush();
    readBodies();
    return { tokens, end: src.length };
  };
  return read(source, 0, "", 0).tokens;
}
