function jsonText(value, level = 0, column = level * 2) {
  const padding = "  ".repeat(level);
  const childPadding = `${padding}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const compact = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    if (
      value.every((item) => item === null || typeof item !== "object") &&
      column + compact.length <= 100
    )
      return compact;
    return `[\n${value.map((item) => `${childPadding}${jsonText(item, level + 1)}`).join(",\n")}\n${padding}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return `{\n${entries
      .map(([key, child]) => {
        const prefix = `${childPadding}${JSON.stringify(key)}: `;
        return `${prefix}${jsonText(child, level + 1, prefix.length)}`;
      })
      .join(",\n")}\n${padding}}`;
  }
  return JSON.stringify(value);
}

export function formatJsonConfiguration(value) {
  return `${jsonText(value)}\n`;
}
