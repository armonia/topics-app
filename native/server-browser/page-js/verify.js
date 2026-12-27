(items) => items.map((check) => {
  let element = null;
  try {
    element = document.querySelector(check.selector);
  } catch (error) {
    return { selector: check.selector, status: "fail", value: null, error: error instanceof Error ? error.message : String(error) };
  }
  if (!element)
    return { selector: check.selector, status: "fail", value: null, error: "element not found" };
  const value = {};
  const failures = [];
  if (check.text !== undefined) {
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    value.text = text;
    if (!text.includes(check.text))
      failures.push(`text does not contain ${JSON.stringify(check.text)}`);
  }
  if (check.visible !== undefined) {
    const style = getComputedStyle(element);
    const visible = element.getClientRects().length > 0 && style.display !== "none" && style.visibility !== "hidden";
    value.visible = visible;
    if (visible !== check.visible)
      failures.push(`visible was ${visible}`);
  }
  if (check.style) {
    const style = getComputedStyle(element);
    const found = {};
    for (const [property, expected] of Object.entries(check.style)) {
      const actual = style.getPropertyValue(property).trim();
      found[property] = actual;
      if (actual !== expected)
        failures.push(`${property} was ${JSON.stringify(actual)}`);
    }
    value.style = found;
  }
  return { selector: check.selector, status: failures.length ? "fail" : "pass", value, ...failures.length ? { error: failures.join("; ") } : {} };
})
