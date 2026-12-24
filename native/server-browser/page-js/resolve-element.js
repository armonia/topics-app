(p) => {
  const target = document.elementFromPoint(p.x, p.y);
  if (!target)
    return null;
  const segments = [];
  let cur = target;
  while (cur && cur !== document.documentElement) {
    const parent = cur.parentElement;
    const siblings = parent ? Array.from(parent.children).filter((c) => c.tagName === cur.tagName) : [];
    const idx = parent ? siblings.indexOf(cur) + 1 : 1;
    segments.unshift(`${cur.tagName.toLowerCase()}[${idx}]`);
    cur = parent;
  }
  const path = "/html/" + segments.join("/");
  const tag = target.tagName.toLowerCase();
  const idAttr = target.id ? `#${target.id}` : "";
  let classes = "";
  const classAttr = target.getAttribute("class");
  if (classAttr) {
    const parts = classAttr.split(/\s+/).filter(Boolean).slice(0, 3);
    if (parts.length > 0)
      classes = "." + parts.join(".");
  }
  const cssPath = `${tag}${idAttr}${classes}`;
  const r = target.getBoundingClientRect();
  const txt = (target.textContent || "").trim();
  const text = txt.length > 0 ? txt.slice(0, 80) : undefined;
  return {
    path,
    cssPath,
    bbox: {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height)
    },
    text
  };
}
