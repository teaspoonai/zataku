import { Emitter } from "../core/emitter";
import type { CommandRegistry } from "../core/commands";
import type { Store } from "../core/store";
import { hex, mix, parse } from "./color";
import { COLOR_VARS, type Theme, type ThemeColors } from "./types";
import { fromVSCode } from "./vscode";

// Themes. A theme is a name, a scheme (dark or light) and the shell's dozen colours; the format
// they come in is VS Code's (vscode.ts), so any of its themes can be given to the app as it is.
// Two are built in; "system" is whichever of those the device asks for. An app adds more
// (themes.add), and so does the user, from a file (themes.load): those are remembered.
//
// The theme in use is custom properties on the root, which everything is drawn from, Dockview's
// look included. MCP Apps get the same colours as the style variables their standard names
// (appStyles), so what an agent shows matches the shell.

const DARK: Theme = {
  id: "dark",
  name: "Dark",
  scheme: "dark",
  colors: {
    bg: "#0f1115",
    surface: "#171a21",
    surface2: "#1f232c",
    border: "#2c313c",
    text: "#e7e9ee",
    dim: "#9aa1ad",
    accent: "#6d8dff",
    accentText: "#0b0d12",
    danger: "#ff6b6b",
    warning: "#e5b454",
    success: "#5fd38d",
    user: "#27304a",
    shadow: "0 12px 40px rgba(0, 0, 0, 0.45)",
  },
};
const LIGHT: Theme = {
  id: "light",
  name: "Light",
  scheme: "light",
  colors: {
    bg: "#eef0f4",
    surface: "#ffffff",
    surface2: "#f3f5f8",
    border: "#d9dde5",
    text: "#1a1d23",
    dim: "#626a78",
    accent: "#3f5fe0",
    accentText: "#ffffff",
    danger: "#c62828",
    warning: "#9a6700",
    success: "#1a7f37",
    user: "#e2e8ff",
    shadow: "0 12px 40px rgba(20, 30, 60, 0.18)",
  },
};

/** the choice that follows the device */
export const SYSTEM = "system";

export interface ThemeEvents extends Record<string, unknown> {
  /** another theme is in use, or the list changed */
  change: void;
}

export interface ThemeChoice {
  id: string;
  name: string;
  scheme: "dark" | "light" | "auto";
  mine: boolean;
}

export class ThemeManager {
  readonly events = new Emitter<ThemeEvents>();
  private themes = new Map<string, Theme>([
    [DARK.id, DARK],
    [LIGHT.id, LIGHT],
  ]);
  private mine = new Set<string>();
  private choice: string;
  private commands = new Map<string, () => void>();
  private media =
    typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

  constructor(
    private root: HTMLElement,
    private store: Store,
    private registry: CommandRegistry,
  ) {
    for (const t of store.get<Theme[]>("mine", []))
      if (valid(t)) {
        this.themes.set(t.id, t);
        this.mine.add(t.id);
      }
    this.choice = store.get("choice", SYSTEM);
    this.media?.addEventListener?.("change", () => {
      if (this.choice === SYSTEM || !this.themes.has(this.choice)) {
        this.apply();
        this.events.emit("change", undefined);
      }
    });
    for (const t of this.themes.values()) this.command(t);
    registry.register(
      {
        id: "theme.system",
        title: "Theme: follow the device",
        description: "Dark or light, as the device is set.",
        run: () => {
          this.use(SYSTEM);
        },
      },
      {
        id: "theme.set",
        title: "Change the theme",
        agent: true,
        description: () =>
          `Change how the app looks. Themes: ${this.list()
            .map(
              (t) =>
                `${t.id} (${t.name}, ${t.scheme === "auto" ? "dark or light with the device" : t.scheme})`,
            )
            .join("; ")}. In use: ${this.choice}.`,
        input: {
          type: "object",
          properties: { theme: { type: "string", description: "a theme's id or name" } },
          required: ["theme"],
        },
        run: (args) => {
          const want = String(args.theme).trim().toLowerCase();
          const found =
            this.list().find((t) => t.id === want) ??
            this.list().find((t) => t.name.toLowerCase() === want) ??
            this.list().find((t) => t.name.toLowerCase().includes(want));
          if (!found)
            throw new Error(
              `no theme "${String(args.theme)}": there is ${this.list()
                .map((t) => `"${t.id}"`)
                .join(", ")}`,
            );
          this.use(found.id);
          return `The theme is ${found.name}.`;
        },
      },
    );
    this.apply();
  }

  /** every choice there is, "system" first */
  list(): ThemeChoice[] {
    return [
      { id: SYSTEM, name: "System", scheme: "auto", mine: false },
      ...[...this.themes.values()].map((t) => ({
        id: t.id,
        name: t.name,
        scheme: t.scheme,
        mine: this.mine.has(t.id),
      })),
    ];
  }

  /** the choice in use: a theme's id, or "system" */
  get selected(): string {
    return this.themes.has(this.choice) ? this.choice : SYSTEM;
  }

  /** the theme the app is drawn with now */
  get current(): Theme {
    return this.themes.get(this.choice) ?? (this.media?.matches ? LIGHT : DARK);
  }

  use(id: string) {
    if (id !== SYSTEM && !this.themes.has(id)) throw new Error(`no theme "${id}"`);
    this.choice = id;
    this.store.set("choice", id);
    this.apply();
    this.events.emit("change", undefined);
  }

  /** offer a theme (an app's own, or a bundled one). A VS Code theme goes through fromVSCode first. */
  add(theme: Theme): Theme {
    if (!valid(theme)) throw new Error("not a theme");
    if (theme.id === SYSTEM) theme = { ...theme, id: `${theme.id}-theme` };
    const known = this.themes.has(theme.id);
    this.themes.set(theme.id, theme);
    if (!known) this.command(theme);
    if (this.choice === theme.id) this.apply(); // the one in use, now here (or changed)
    this.events.emit("change", undefined);
    return theme;
  }

  /** a VS Code theme file from the user: added, remembered, and put to use */
  load(text: string, fileName = "Theme"): Theme {
    const parsed = fromVSCode(
      text,
      fileName.replace(/\.[^.]*$/, "").replace(/[-_]?color-theme$/i, "") || "Theme",
    );
    const builtIn = this.themes.has(parsed.id) && !this.mine.has(parsed.id);
    const theme = this.add(builtIn ? { ...parsed, id: `${parsed.id}-2` } : parsed);
    this.mine.add(theme.id);
    this.remember();
    this.use(theme.id);
    return theme;
  }

  /** forget a theme the user loaded */
  remove(id: string) {
    if (!this.mine.has(id)) return;
    this.mine.delete(id);
    this.themes.delete(id);
    this.commands.get(id)?.();
    this.commands.delete(id);
    this.remember();
    if (this.choice === id) this.use(SYSTEM);
    else this.events.emit("change", undefined);
  }

  /** for MCP Apps: the scheme, and the theme under the style variables' standard names */
  appStyles(): { theme: "dark" | "light"; variables: Record<string, string> } {
    const t = this.current,
      c = t.colors;
    const p = (v: string) => parse(v) ?? parse(t.scheme === "dark" ? "#808080" : "#808080")!;
    const tint = (v: string, amount = 0.16) => hex(mix(p(c.surface), p(v), amount));
    const fade = (v: string, amount: number) => hex(mix(p(v), p(c.surface), amount));
    const style = getComputedStyle(this.root);
    const font = style.getPropertyValue("--zt-font").trim() || "system-ui, sans-serif";
    return {
      theme: t.scheme,
      variables: {
        "--color-background-primary": c.surface,
        "--color-background-secondary": c.surface2,
        "--color-background-tertiary": c.bg,
        "--color-background-inverse": c.text,
        "--color-background-ghost": "transparent",
        "--color-background-disabled": c.surface2,
        "--color-background-info": tint(c.accent),
        "--color-background-danger": tint(c.danger),
        "--color-background-success": tint(c.success),
        "--color-background-warning": tint(c.warning),
        "--color-text-primary": c.text,
        "--color-text-secondary": c.dim,
        "--color-text-tertiary": fade(c.dim, 0.25),
        "--color-text-inverse": c.surface,
        "--color-text-ghost": c.dim,
        "--color-text-disabled": fade(c.dim, 0.4),
        "--color-text-info": c.accent,
        "--color-text-danger": c.danger,
        "--color-text-success": c.success,
        "--color-text-warning": c.warning,
        "--color-border-primary": c.border,
        "--color-border-secondary": fade(c.border, 0.4),
        "--color-border-tertiary": fade(c.border, 0.65),
        "--color-border-inverse": c.text,
        "--color-border-ghost": "transparent",
        "--color-border-disabled": fade(c.border, 0.4),
        "--color-border-info": c.accent,
        "--color-border-danger": c.danger,
        "--color-border-success": c.success,
        "--color-border-warning": c.warning,
        "--color-ring-primary": c.accent,
        "--color-ring-secondary": c.dim,
        "--color-ring-inverse": c.text,
        "--color-ring-info": c.accent,
        "--color-ring-danger": c.danger,
        "--color-ring-success": c.success,
        "--color-ring-warning": c.warning,
        "--font-sans": font,
        "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        "--font-weight-normal": "400",
        "--font-weight-medium": "500",
        "--font-weight-semibold": "600",
        "--font-weight-bold": "700",
        "--border-radius-xs": "4px",
        "--border-radius-sm": "6px",
        "--border-radius-md": "8px",
        "--border-radius-lg": "12px",
        "--border-radius-xl": "16px",
        "--border-radius-full": "9999px",
        "--border-width-regular": "1px",
        "--shadow-hairline": `0 0 0 1px ${c.border}`,
        "--shadow-sm": "0 1px 2px rgba(0, 0, 0, 0.12)",
        "--shadow-md": "0 4px 12px rgba(0, 0, 0, 0.18)",
        "--shadow-lg": c.shadow,
      },
    };
  }

  private apply() {
    const t = this.current,
      st = this.root.style;
    for (const key of Object.keys(COLOR_VARS) as (keyof ThemeColors)[])
      st.setProperty(COLOR_VARS[key], t.colors[key]);
    st.colorScheme = t.scheme; // the browser's own parts: fields, scroll bars
    this.root.dataset.scheme = t.scheme;
    this.root.dataset.theme = t.id;
  }

  /** each theme is in the palette */
  private command(t: Theme) {
    this.commands.get(t.id)?.();
    this.commands.set(
      t.id,
      this.registry.register({
        id: `theme.use.${t.id}`,
        title: `Theme: ${t.name}`,
        description: `The ${t.name} theme (${t.scheme}).`,
        run: () => {
          this.use(t.id);
        },
      }),
    );
  }

  private remember() {
    this.store.set("mine", [...this.mine].map((id) => this.themes.get(id)).filter(Boolean));
  }
}

function valid(t: unknown): t is Theme {
  const x = t as Theme;
  return (
    !!x &&
    typeof x.id === "string" &&
    typeof x.name === "string" &&
    (x.scheme === "dark" || x.scheme === "light") &&
    !!x.colors &&
    (Object.keys(COLOR_VARS) as (keyof ThemeColors)[]).every(
      (k) => typeof x.colors[k] === "string" && !/[;{}<]/.test(x.colors[k]),
    )
  );
}
