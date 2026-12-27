(spec) => {
    const read = (el, attr) => {
      if (!el)
        return null;
      if (attr)
        return el.getAttribute(attr);
      return (el.innerText || el.value || "").trim();
    }, out = {};
    for (const [k, v] of Object.entries(spec))
      if (typeof v === "string")
        out[k] = read(document.querySelector(v));
      else if (v && v.all)
        out[k] = Array.from(document.querySelectorAll(v.selector)).map((e) => read(e, v.attr));
      else if (v)
        out[k] = read(document.querySelector(v.selector), v.attr);
      else
        out[k] = null;
    return out;
  }
