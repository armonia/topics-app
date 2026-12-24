(opts) => {
  const max = opts && opts.max || 200, visible = (el) => {
    const rects = el.getClientRects();
    if (!rects || rects.length === 0)
      return !1;
    const s = window.getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || s.opacity === "0")
      return !1;
    const r = el.getBoundingClientRect();
    return r.width >= 1 || r.height >= 1;
  }, txt = (s) => (s || "").replace(/\s+/g, " ").trim(), accName = (el) => {
    let n = el.getAttribute("aria-label");
    if (!n) {
      const lb = el.getAttribute("aria-labelledby");
      if (lb)
        n = lb.split(/\s+/).map((id) => {
          const e = document.getElementById(id);
          return e ? e.innerText : "";
        }).join(" ");
    }
    if (!n)
      n = el.getAttribute("alt");
    if (!n)
      n = el.getAttribute("placeholder");
    if (!n && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"))
      n = el.getAttribute("name");
    if (!n)
      n = el.innerText;
    if (!n)
      n = el.getAttribute("title");
    if (!n)
      n = el.getAttribute("value");
    n = txt(n);
    if (n.length > 120)
      n = n.slice(0, 119) + "\u2026";
    return n;
  }, roleOf = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit)
      return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a")
      return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "button")
      return "button";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox")
        return "checkbox";
      if (t === "radio")
        return "radio";
      if (t === "submit" || t === "button" || t === "reset")
        return "button";
      if (t === "search")
        return "searchbox";
      if (t === "hidden")
        return "hidden";
      return "textbox";
    }
    if (tag === "select")
      return "combobox";
    if (tag === "textarea")
      return "textbox";
    if (tag === "summary")
      return "disclosure";
    return tag;
  }, selector = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "summary",
    "[role]",
    '[contenteditable=""]',
    '[contenteditable="true"]',
    "[onclick]",
    "[tabindex]:not([tabindex='-1'])"
  ].join(",");
  document.querySelectorAll("[data-topics-ref]").forEach((e) => e.removeAttribute("data-topics-ref"));
  const editable = new Set([
    "textbox",
    "combobox",
    "checkbox",
    "radio",
    "searchbox"
  ]), out = [], seen = new Set;
  let truncated = !1;
  for (const el of Array.from(document.querySelectorAll(selector))) {
    if (out.length >= max) {
      truncated = !0;
      break;
    }
    if (seen.has(el))
      continue;
    seen.add(el);
    const role = roleOf(el);
    if (role === "hidden" || role === "generic")
      continue;
    if (!visible(el))
      continue;
    const name = accName(el);
    if (!name && !editable.has(role))
      continue;
    const ref = out.length + 1;
    el.setAttribute("data-topics-ref", String(ref));
    const item = { ref, role, name };
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t !== "text")
        item.type = t;
      if (el.value)
        item.value = String(el.value).slice(0, 60);
      if (el.checked)
        item.checked = !0;
    }
    if (el.disabled)
      item.disabled = !0;
    out.push(item);
  }
  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(window.scrollY),
    scrollMaxY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
    elements: out,
    truncated
  };
}
