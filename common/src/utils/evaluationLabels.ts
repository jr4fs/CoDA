/** New evaluation exports encode arrays as JSON; historical CSVs use commas. */
export function parseEvaluationLabels(value: unknown): string[] {
  if (Array.isArray(value))
    return value.filter((v): v is string => typeof v === "string");
  const text = String(value ?? "");
  if (text.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string"))
        return parsed;
    } catch {
      /* Historical labels may begin with a bracket. */
    }
  }
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Preserve exact matches and accept unambiguous spelling variants on import. */
export function configuredLabelResolver(names: string[]) {
  const key = (name: string) => name.trim().toLowerCase().replace(/[\s_]+/g, " ");
  const exact = new Set(names);
  const normalized = new Map<string, string | undefined>();
  for (const name of names) {
    const normalizedName = key(name);
    normalized.set(normalizedName, normalized.has(normalizedName) ? undefined : name);
  }
  return (name: string) => exact.has(name) ? name : normalized.get(key(name));
}
