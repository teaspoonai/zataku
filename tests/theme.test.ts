import { describe, expect, it } from "vitest";
import { contrast, parse } from "../src/theme/color";
import { fromVSCode, parseJsonc, ThemeError } from "../src/theme/vscode";
import { createShell } from "../src/core/shell";
import { bundledThemes } from "../themes";

const shell = () => createShell(document.createElement("div"), { storageKey: `t${Math.random()}` });
const ratio = (a: string, b: string) => contrast(parse(a)!, parse(b)!);

describe("VS Code themes", () => {
  it("reads JSON with comments and trailing commas", () => {
    expect(parseJsonc('{ // a comment\n "a": "http://x/*y*/", /* b */ "c": [1, 2,], }')).toEqual({
      a: "http://x/*y*/",
      c: [1, 2],
    });
  });

  it("maps a theme's colours, laying see-through ones over what is behind them", () => {
    const t = fromVSCode({
      name: "My Theme",
      type: "dark",
      colors: {
        "editor.background": "#101010",
        "sideBar.background": "#202020",
        foreground: "#eeeeee",
        "button.background": "#ff0000",
        "list.hoverBackground": "#ffffff20",
        errorForeground: "#f00",
      },
    });
    expect(t).toMatchObject({ id: "my-theme", name: "My Theme", scheme: "dark" });
    expect(t.colors).toMatchObject({
      bg: "#101010",
      surface: "#202020",
      text: "#eeeeee",
      accent: "#ff0000",
      danger: "#ff0000",
    });
    expect(t.colors.surface2).toBe("#3c3c3c"); // #ffffff at 20/255 over #202020
  });

  it("makes a whole, readable theme from very little", () => {
    for (const colors of [
      { "editor.background": "#fafafa" },
      { "editor.background": "#1b1b1b" },
      { foreground: "#222222" },
      {},
    ]) {
      const t = fromVSCode({ colors }, "Bare");
      expect(t.name).toBe("Bare");
      expect(ratio(t.colors.text, t.colors.surface)).toBeGreaterThan(7);
      expect(ratio(t.colors.dim, t.colors.surface)).toBeGreaterThan(3);
      expect(ratio(t.colors.accentText, t.colors.accent)).toBeGreaterThan(3);
      expect(ratio(t.colors.border, t.colors.surface)).toBeGreaterThan(1.08);
    }
    expect(fromVSCode({ colors: { "editor.background": "#fafafa" } }).scheme).toBe("light");
    expect(fromVSCode({ type: "vs-dark", colors: {} }).scheme).toBe("dark");
  });

  it("doesn't trust a theme's choices where they can't be read", () => {
    const t = fromVSCode({
      type: "dark",
      colors: {
        "editor.background": "#202020",
        "sideBar.border": "#202020",
        "button.background": "#eeeeee",
        "button.foreground": "#ffffff",
        descriptionForeground: "#252525",
      },
    });
    expect(ratio(t.colors.border, t.colors.surface)).toBeGreaterThan(1.08);
    expect(t.colors.accentText).toBe("#000000");
    expect(ratio(t.colors.dim, t.colors.surface)).toBeGreaterThan(3);
  });

  it("says what is wrong with a file that isn't one", () => {
    expect(() => fromVSCode("not json")).toThrow(ThemeError);
    expect(() => fromVSCode('{"tokenColors": []}')).toThrow(/no "colors"/);
    expect(() => fromVSCode('{"include": "./base.json"}')).toThrow(/another file/);
  });

  it("the bundled themes read well", () => {
    expect(bundledThemes.map((t) => `${t.id}:${t.scheme}`)).toEqual([
      "dracula:dark",
      "nord:dark",
      "solarized-light:light",
    ]);
    for (const t of bundledThemes) {
      expect(ratio(t.colors.text, t.colors.surface), t.name).toBeGreaterThan(4.5);
      expect(ratio(t.colors.accentText, t.colors.accent), t.name).toBeGreaterThan(3);
    }
  });
});

describe("themes in the shell", () => {
  it("draws the root from the theme in use, and remembers the choice", () => {
    const s = shell();
    expect(s.themes.selected).toBe("system");
    s.themes.add(bundledThemes[0]!);
    s.themes.use("dracula");
    expect(s.root.style.getPropertyValue("--zt-surface")).toBe("#21222c");
    expect(s.root.dataset.scheme).toBe("dark");
    expect(s.store.scope("themes").get("choice", "")).toBe("dracula");
    expect(() => s.themes.use("nope")).toThrow();
  });

  it("a loaded file is added, used, remembered, and can be forgotten", () => {
    const s = shell();
    const t = s.themes.load(
      '{ "name": "Paper", "type": "light", "colors": { "editor.background": "#fffdf5" } }',
      "paper-color-theme.json",
    );
    expect(s.themes.selected).toBe(t.id);
    expect(s.themes.list().find((x) => x.id === "paper")).toMatchObject({
      name: "Paper",
      scheme: "light",
      mine: true,
    });
    expect(s.store.scope("themes").get<unknown[]>("mine", [])).toHaveLength(1);
    expect(s.commands.get("theme.use.paper")).toBeDefined();
    s.themes.remove("paper");
    expect(s.themes.selected).toBe("system");
    expect(s.commands.get("theme.use.paper")).toBeUndefined();
    expect(() => s.themes.load("{}", "x.json")).toThrow(ThemeError);
  });

  it("the agent changes the theme by id or by name", async () => {
    const s = shell();
    for (const t of bundledThemes) s.themes.add(t);
    expect(s.commands.get("theme.set")?.agent).toBe(true);
    expect(await s.commands.run("theme.set", { theme: "Solarized Light" })).toBe(
      "The theme is Solarized Light.",
    );
    expect(s.themes.current.scheme).toBe("light");
    await s.commands.run("theme.set", { theme: "nord" });
    expect(s.themes.selected).toBe("nord");
    await expect(s.commands.run("theme.set", { theme: "zzz" })).rejects.toThrow(
      /there is "system"/,
    );
  });

  it("gives apps the theme under the standard style variables", () => {
    const s = shell();
    s.themes.add(bundledThemes[0]!);
    s.themes.use("dracula");
    const look = s.themes.appStyles();
    expect(look.theme).toBe("dark");
    expect(look.variables).toMatchObject({
      "--color-background-primary": "#21222c",
      "--color-text-primary": "#f8f8f2",
      "--color-ring-primary": "#bd93f9",
      "--color-text-danger": "#ff5555",
    });
    for (const v of Object.values(look.variables)) expect(v).not.toMatch(/var\(|NaN|undefined/);
  });
});
