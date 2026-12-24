(max) => {
    const selectors = [
      "button",
      '[role="button"]',
      "a[href]",
      'input:not([type="hidden"])',
      "select",
      "textarea",
      "[onclick]",
      '[tabindex]:not([tabindex="-1"])',
      '[role="link"]',
      '[role="menuitem"]',
      '[role="checkbox"]',
      '[role="radio"]'
    ].join(","), seen = new Set, out = [];
    let counter = 0;
    const nodes = document.querySelectorAll(selectors);
    for (const node of Array.from(nodes)) {
      if (seen.has(node))
        continue;
      seen.add(node);
      if (out.length >= max)
        break;
      const rect = node.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4)
        continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight)
        continue;
      if (rect.right < 0 || rect.left > window.innerWidth)
        continue;
      counter += 1;
      const id = counter, el = node;
      el.setAttribute("data-topics-idx", String(id));
      const tagName = (node.tagName || "").toLowerCase(), ariaRole = node.getAttribute("role"), role = ariaRole && ariaRole.trim() ? ariaRole : tagName, ariaLabel = node.getAttribute("aria-label"), titleAttr = node.getAttribute("title"), innerText = (el.innerText || "").replace(/\s+/g, " ").trim(), name = ariaLabel && ariaLabel.trim() || titleAttr && titleAttr.trim() || innerText.slice(0, 80) || "";
      out.push({
        id,
        role,
        name,
        bbox: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        },
        text: innerText.slice(0, 200),
        tagName
      });
    }
    return out;
  }
