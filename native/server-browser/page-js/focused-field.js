() => {
  if (!document.hasFocus())
    return null;
  let el = document.activeElement;
  for (let hops = 0;el && hops < 8; hops++) {
    const inner = el.shadowRoot?.activeElement;
    if (!inner)
      break;
    el = inner;
  }
  if (!el || el === document.body || el === document.documentElement)
    return null;
  const tag = el.tagName.toLowerCase();
  const editable = tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
  if (!editable)
    return null;
  const attr = (name) => (el.getAttribute(name) || "").trim().toLowerCase();
  return {
    tag,
    type: tag === "input" ? attr("type") : "",
    inputMode: attr("inputmode"),
    enterKeyHint: attr("enterkeyhint"),
    autoCapitalize: attr("autocapitalize"),
    autoCorrect: attr("autocorrect"),
    spellCheck: attr("spellcheck"),
    disabled: el.hasAttribute("disabled"),
    readOnly: el.hasAttribute("readonly"),
    inForm: !!el.closest("form")
  };
}
