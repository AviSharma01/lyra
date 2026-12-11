// Reads tokens.css for code that needs numbers (Framer Motion, the line-count maths), so the
// CSS file stays the one source. Read on first use, once the stylesheet has loaded.
const values = new Map<string, string>();

function token(name: string): string {
  let value = values.get(name);
  if (value === undefined) {
    value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if (value !== "") values.set(name, value);
  }
  return value;
}

// "72px" → 72, "250ms" → 250.
export const cssNumber = (name: string): number => parseFloat(token(name));

// "cubic-bezier(a, b, c, d)" → [a, b, c, d], the form Framer Motion takes.
export function cssEase(name: string): [number, number, number, number] {
  const [a = 0, b = 0, c = 1, d = 1] = (token(name).match(/[\d.]+/g) ?? []).map(Number);
  return [a, b, c, d];
}
