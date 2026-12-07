import { BLACK, WHITE, contrast, hex, luminance, mix, over, parse, type Rgba } from "./color";
import type { Theme, ThemeColors } from "./types";

// A VS Code colour theme (the JSON file an extension ships: { name, type, colors, tokenColors })
// read as a theme for this shell. The format has hundreds of keys; a docking workspace with a
// chat needs about a dozen colours, each taken from the first key a theme defines, in the order
// below, and worked out from the others when it defines none. So a theme with only a handful of
// colours still gives a whole look.
//
// Not read: `include` (a theme split over files: give the merged file), `tokenColors` and
// `semanticTokenColors` (syntax colours; nothing here highlights code yet).

export class ThemeError extends Error {}

/** JSON with comments and trailing commas, as VS Code's own files have */
export function parseJsonc(text: string): unknown {
  let out = "",
    i = 0;
  while (i < text.length) {
    const c = text[i],
      d = text[i + 1];
    if (c === '"') {
      // a string: copied whole
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && d === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "theme";

/** a VS Code theme, as its text or already parsed */
export function fromVSCode(source: string | unknown, fallbackName = "Theme"): Theme {
  let json: unknown;
  try {
    json = typeof source === "string" ? parseJsonc(source) : source;
  } catch {
    throw new ThemeError("That file isn't JSON.");
  }
  const t = json as { name?: unknown; type?: unknown; colors?: unknown; include?: unknown };
  if (!t || typeof t !== "object" || !t.colors || typeof t.colors !== "object") {
    throw new ThemeError(
      t && typeof t === "object" && typeof t.include === "string"
        ? "This theme keeps its colours in another file (include). Use the merged theme file."
        : 'This isn\'t a VS Code colour theme: it has no "colors".',
    );
  }
  const colors = t.colors as Record<string, unknown>;
  /** the first of these keys the theme sets, as it would look on `base` */
  const pick = (base: Rgba | null, ...keys: string[]): Rgba | null => {
    for (const k of keys) {
      const c = parse(colors[k]);
      if (c && c.a > 0) return base ? over(c, base) : c.a < 1 ? null : c;
    }
    return null;
  };

  const kind = typeof t.type === "string" ? t.type : "";
  let bg = pick(null, "editor.background", "sideBar.background", "panel.background");
  const textRaw = pick(null, "foreground", "editor.foreground", "sideBar.foreground");
  // the scheme: what the theme says, else what its colours say
  const dark = kind.includes("light")
    ? false
    : kind.includes("dark") || kind === "hc-black"
      ? true
      : bg
        ? luminance(bg) < 0.4
        : textRaw
          ? luminance(textRaw) > 0.5
          : true;
  bg ??= dark ? parse("#1e1e1e")! : parse("#ffffff")!;
  const text = textRaw ? over(textRaw, bg) : dark ? parse("#d4d4d4")! : parse("#333333")!;

  const surface =
    pick(
      bg,
      "sideBar.background",
      "panel.background",
      "editorWidget.background",
      "editorGroupHeader.tabsBackground",
    ) ?? bg;
  const raised = pick(
    surface,
    "list.hoverBackground",
    "button.secondaryBackground",
    "input.background",
    "tab.inactiveBackground",
  );
  const surface2 = raised && contrast(raised, surface) > 1.04 ? raised : mix(surface, text, 0.08);
  const border0 = pick(
    surface,
    "sideBar.border",
    "editorGroup.border",
    "panel.border",
    "contrastBorder",
    "input.border",
    "editorWidget.border",
  );
  // a border the theme made the same as its background is no border: keep panels apart anyway
  const border = border0 && contrast(border0, surface) > 1.08 ? border0 : mix(surface, text, 0.16);
  const dim0 = pick(
    surface,
    "descriptionForeground",
    "tab.inactiveForeground",
    "sideBarSectionHeader.foreground",
    "editorLineNumber.foreground",
  );
  const dim = dim0 && contrast(dim0, surface) >= 3 ? dim0 : mix(text, surface, 0.38);
  const accent =
    pick(
      surface,
      "button.background",
      "focusBorder",
      "textLink.foreground",
      "activityBarBadge.background",
      "progressBar.background",
    ) ?? (dark ? parse("#6d8dff")! : parse("#3f5fe0")!);
  const accentText0 = pick(accent, "button.foreground");
  const accentText =
    accentText0 && contrast(accentText0, accent) >= 3
      ? accentText0
      : contrast(WHITE, accent) >= contrast(BLACK, accent)
        ? WHITE
        : BLACK;
  const status = (fallbackDark: string, fallbackLight: string, ...keys: string[]) =>
    pick(surface, ...keys) ?? parse(dark ? fallbackDark : fallbackLight)!;
  const danger = status(
    "#ff6b6b",
    "#c62828",
    "errorForeground",
    "editorError.foreground",
    "terminal.ansiRed",
    "inputValidation.errorBorder",
  );
  const warning = status(
    "#e5b454",
    "#9a6700",
    "editorWarning.foreground",
    "list.warningForeground",
    "terminal.ansiYellow",
  );
  const success = status(
    "#5fd38d",
    "#1a7f37",
    "terminal.ansiGreen",
    "gitDecoration.addedResourceForeground",
    "testing.iconPassed",
  );
  const selection = pick(
    surface,
    "list.activeSelectionBackground",
    "editor.selectionBackground",
    "list.inactiveSelectionBackground",
  );
  const user =
    selection && contrast(text, selection) >= 4.5 && contrast(selection, surface) > 1.1
      ? selection
      : mix(surface, accent, 0.22);
  const shadowColor = parse(colors["widget.shadow"]) ?? { ...BLACK, a: dark ? 0.45 : 0.18 };

  const name = typeof t.name === "string" && t.name.trim() ? t.name.trim() : fallbackName;
  const c: ThemeColors = {
    bg: hex(bg),
    surface: hex(surface),
    surface2: hex(surface2),
    border: hex(border),
    text: hex(text),
    dim: hex(dim),
    accent: hex(accent),
    accentText: hex(accentText),
    danger: hex(danger),
    warning: hex(warning),
    success: hex(success),
    user: hex(user),
    shadow: `0 12px 40px ${hex(shadowColor)}`,
  };
  return { id: slug(name), name, scheme: dark ? "dark" : "light", colors: c };
}
