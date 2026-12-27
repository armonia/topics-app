(p) => {
  try {
    const q = (sel) => document.querySelector(sel);
    let input = p.ref != null ? q('[data-topics-ref="' + p.ref + '"]') : q("input[type=file]");
    if (!input)
      return JSON.stringify({
        error: p.ref != null ? "no element with ref " + p.ref : "no <input type=file> found"
      });
    if (!(input.tagName === "INPUT" && input.type === "file")) {
      const inner = input.querySelector && input.querySelector("input[type=file]");
      if (inner)
        input = inner;
      else
        return JSON.stringify({ error: "ref " + p.ref + " is not a file input" });
    }
    const bin = atob(p.dataB64), bytes = new Uint8Array(bin.length);
    for (let i = 0;i < bin.length; i++)
      bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], p.filename || "upload", {
      type: p.mime || "application/octet-stream"
    }), dt = new DataTransfer;
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: !0 }));
    input.dispatchEvent(new Event("change", { bubbles: !0 }));
    return JSON.stringify({ ok: !0, name: file.name, size: file.size, type: file.type });
  } catch (e) {
    return JSON.stringify({ error: String(e && e.message || e) });
  }
}
