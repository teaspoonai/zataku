// Colour arithmetic for themes: hex in (as VS Code themes write them: #rgb, #rgba, #rrggbb,
// #rrggbbaa), hex out.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parse(hex: unknown): Rgba | null {
  if (typeof hex !== "string") return null;
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim());
  if (!m) return null;
  let s = m[1] ?? "";
  if (s.length <= 4) s = [...s].map((c) => c + c).join("");
  const n = (i: number) => parseInt(s.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: s.length === 8 ? n(6) / 255 : 1 };
}

export function hex(c: Rgba): string {
  const p = (v: number) =>
    Math.round(Math.max(0, Math.min(255, v)))
      .toString(16)
      .padStart(2, "0");
  return `#${p(c.r)}${p(c.g)}${p(c.b)}${c.a < 1 ? p(c.a * 255) : ""}`;
}

/** `top` laid over `base`: what a see-through colour looks like on its background */
export function over(top: Rgba, base: Rgba): Rgba {
  const a = top.a + base.a * (1 - top.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const ch = (t: number, b: number) => (t * top.a + b * base.a * (1 - top.a)) / a;
  return { r: ch(top.r, base.r), g: ch(top.g, base.g), b: ch(top.b, base.b), a };
}

/** `amount` (0–1) of `b` in `a` */
export function mix(a: Rgba, b: Rgba, amount: number): Rgba {
  const ch = (x: number, y: number) => x + (y - x) * amount;
  return { r: ch(a.r, b.r), g: ch(a.g, b.g), b: ch(a.b, b.b), a: ch(a.a, b.a) };
}

/** relative luminance, 0 (black) to 1 (white) */
export function luminance(c: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG contrast ratio, 1 to 21 */
export function contrast(a: Rgba, b: Rgba): number {
  const la = luminance(a),
    lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 },
  WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
