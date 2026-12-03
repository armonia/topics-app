/** The JSON body of a request as a plain object; anything else (bad JSON, an array, a scalar) reads as `{}`. */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
