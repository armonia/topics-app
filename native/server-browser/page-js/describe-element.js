(p) => {
  const target = document.elementFromPoint(p.x, p.y);
  if (!target)
    return null;
  const maxHtml = p.maxHtml && p.maxHtml > 0 ? p.maxHtml : 4000, maxDepth = p.maxDepth && p.maxDepth > 0 ? p.maxDepth : 3, componentMetadata = (el) => {
    try {
      const node = el, reactKey = Object.keys(el).find((key) => key.startsWith("__reactFiber$"));
      if (reactKey) {
        let fiber = node[reactKey];
        const hostFiber = fiber;
        let componentFiber = null;
        const owners = [];
        let file, line;
        const hostSource = hostFiber?._debugSource;
        if (typeof hostSource?.fileName === "string")
          file = hostSource.fileName;
        if (typeof hostSource?.lineNumber === "number")
          line = hostSource.lineNumber;
        if (!file) {
          const stackText = typeof hostFiber?._debugStack?.stack === "string" ? hostFiber._debugStack.stack : "", match = Array.from(stackText.matchAll(/(?:\(|@|\s)((?:https?:\/\/[^/\s)]+\/)?[^\s()@]+?\.[cm]?[jt]sx?(?:\?[^\s():]*)?):(\d+):\d+\)?/g)).find((frame) => {
            const path = (frame[1] ?? "").replace(/^https?:\/\/[^/]+\//, "");
            return !/(?:^|\/)node_modules(?:\/|$)|\.vite\/deps/i.test(path) && !/^react(?:-dom|-jsx[\w-]*)?[._]/.test(path.split("/").pop() ?? "");
          });
          if (match) {
            file = (match[1] ?? "").replace(/^https?:\/\/[^/]+\//, "").replace(/\?[^/]*$/, "");
            line = Number(match[2]);
          }
        }
        let visited = 0;
        while (fiber && visited < 200) {
          visited++;
          const type = fiber.type;
          if (typeof type === "function") {
            const fn = type, name = typeof fn.displayName === "string" && fn.displayName ? fn.displayName : typeof fn.name === "string" && /^[A-Z][A-Za-z0-9_$]{1,}$/.test(fn.name) ? fn.name : "";
            if (name) {
              if (!componentFiber)
                componentFiber = fiber;
              else if (owners.length < 5)
                owners.push(name);
            }
          }
          fiber = fiber.return;
        }
        if (componentFiber) {
          const type = componentFiber.type;
          return {
            framework: "React",
            name: typeof type.displayName === "string" && type.displayName ? type.displayName : typeof type.name === "string" ? type.name : "",
            ...file ? { file } : {},
            ...line ? { line } : {},
            owners
          };
        }
      }
      const instance = node.__vueParentComponent;
      if (instance?.type) {
        const nameOf = (component) => {
          const type = component?.type;
          if (typeof type?.__name === "string" && type.__name)
            return type.__name;
          return typeof type?.name === "string" ? type.name : "";
        }, name = nameOf(instance);
        if (name) {
          const owners = [];
          let parent = instance.parent;
          while (parent && owners.length < 5) {
            const owner = nameOf(parent);
            if (owner)
              owners.push(owner);
            parent = parent.parent;
          }
          const file = typeof instance.type.__file === "string" ? instance.type.__file : void 0;
          return { framework: "Vue", name, ...file ? { file } : {}, owners };
        }
      }
      const svelte = node.__svelte_meta;
      if (svelte) {
        const sourceFile = typeof svelte.loc?.file === "string" ? svelte.loc.file : void 0, sourceName = sourceFile?.split(/[\\/]/).pop()?.replace(/\.svelte$/i, "") ?? "", name = typeof svelte.componentName === "string" && svelte.componentName ? svelte.componentName : typeof svelte.name === "string" && svelte.name ? svelte.name : sourceName;
        if (name) {
          const file = sourceFile, line = typeof svelte.loc?.line === "number" ? svelte.loc.line : void 0;
          return { framework: "Svelte", name, ...file ? { file } : {}, ...line ? { line } : {}, owners: [] };
        }
      }
    } catch {}
    return;
  }, label = (el) => {
    let out = el.tagName.toLowerCase();
    if (el.id)
      out += "#" + el.id;
    const ca = el.getAttribute("class");
    if (ca) {
      const parts = ca.split(/\s+/).filter(Boolean).slice(0, 3);
      if (parts.length)
        out += "." + parts.join(".");
    }
    return out;
  }, segments = [];
  let cur = target;
  while (cur && cur !== document.documentElement) {
    const node = cur, parent = node.parentElement, siblings = parent ? Array.prototype.filter.call(parent.children, (c) => c.tagName === node.tagName) : [], idx = parent ? siblings.indexOf(node) + 1 : 1;
    segments.unshift(node.tagName.toLowerCase() + "[" + idx + "]");
    cur = parent;
  }
  const path = "/html/" + segments.join("/"), chain = [];
  let walk = target, hops = 0;
  while (walk && walk !== document.documentElement && hops < 8) {
    hops++;
    const el = walk;
    if (el.id) {
      chain.unshift(el.tagName.toLowerCase() + "#" + CSS.escape(el.id));
      break;
    }
    let seg = el.tagName.toLowerCase();
    const ca = el.getAttribute("class");
    if (ca) {
      const first = ca.split(/\s+/).filter(Boolean)[0];
      if (first)
        seg += "." + CSS.escape(first);
    }
    const parent = el.parentElement;
    if (parent) {
      const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === el.tagName);
      if (same.length > 1)
        seg += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";
    }
    chain.unshift(seg);
    walk = parent;
  }
  const selector = chain.join(" > "), ancestors = [];
  let up = target.parentElement;
  while (up && up !== document.documentElement && ancestors.length < 8) {
    ancestors.unshift(label(up));
    up = up.parentElement;
  }
  const VOID = ",area,base,br,col,embed,hr,img,input,link,meta,param,source,track,wbr,", escText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"), escAttr = (s) => escText(s).replace(/"/g, "&quot;"), parts = [];
  let budget = maxHtml, truncated = !1;
  const push = (s) => {
    if (budget <= 0) {
      truncated = !0;
      return;
    }
    if (s.length > budget) {
      parts.push(s.slice(0, budget));
      budget = 0;
      truncated = !0;
      return;
    }
    parts.push(s);
    budget -= s.length;
  }, serialize = (el, depth) => {
    const tag = el.tagName.toLowerCase();
    let open = "<" + tag;
    const attrs = Array.prototype.slice.call(el.attributes);
    for (const at of attrs) {
      const v = at.value.length > 160 ? at.value.slice(0, 160) + "\u2026" : at.value;
      open += " " + at.name + '="' + escAttr(v) + '"';
    }
    push(open + ">");
    if (VOID.indexOf("," + tag + ",") >= 0)
      return;
    if (el.children.length > 0 && depth >= maxDepth) {
      push("<!-- " + el.children.length + " figli omessi -->");
      truncated = !0;
    } else {
      const kids = Array.prototype.slice.call(el.childNodes);
      for (const k of kids) {
        if (budget <= 0) {
          truncated = !0;
          break;
        }
        if (k.nodeType === 1)
          serialize(k, depth + 1);
        else if (k.nodeType === 3) {
          const t = (k.nodeValue || "").replace(/\s+/g, " ");
          if (t.trim())
            push(escText(t.length > 200 ? t.slice(0, 200) + "\u2026" : t));
        }
      }
    }
    parts.push("</" + tag + ">");
  };
  serialize(target, 0);
  const props = [
    "display",
    "position",
    "top",
    "right",
    "bottom",
    "left",
    "z-index",
    "width",
    "height",
    "min-width",
    "max-width",
    "min-height",
    "max-height",
    "margin",
    "padding",
    "border",
    "border-radius",
    "box-shadow",
    "background-color",
    "background-image",
    "color",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "text-align",
    "text-transform",
    "text-decoration",
    "opacity",
    "overflow",
    "flex",
    "flex-direction",
    "flex-wrap",
    "justify-content",
    "align-items",
    "gap",
    "grid-template-columns",
    "grid-template-rows",
    "transform",
    "transition",
    "cursor",
    "white-space"
  ], defaults = {
    "font-weight": "400",
    "text-align": "start",
    flex: "0 1 auto",
    "flex-direction": "row",
    "flex-wrap": "nowrap",
    opacity: "1"
  }, cs = getComputedStyle(target), styles = {};
  for (const prop of props) {
    const v = (cs.getPropertyValue(prop) || "").trim();
    if (!v)
      continue;
    if (defaults[prop] === v)
      continue;
    if (v === "none" || v === "normal" || v === "auto" || v === "static" || v === "visible" || v === "0px" || v === "0s" || v === "nonzero" || v === "rgba(0, 0, 0, 0)" || v === "all 0s ease 0s")
      continue;
    if (v.indexOf("0px none") === 0 || v.indexOf("none solid") === 0)
      continue;
    styles[prop] = v;
  }
  const r = target.getBoundingClientRect(), txt = (target.textContent || "").replace(/\s+/g, " ").trim(), component = componentMetadata(target);
  return {
    path,
    cssPath: label(target),
    selector,
    bbox: {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height)
    },
    ...txt ? { text: txt.slice(0, 200) } : {},
    html: parts.join(""),
    htmlTruncated: truncated,
    ancestors,
    styles,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    url: location.href,
    ...component ? { component } : {}
  };
}
