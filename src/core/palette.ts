import { h, errorText } from "./dom";
import { describe, keyLabel, type Command, type CommandRegistry } from "./commands";

// The command palette: type a few letters of what you want, Enter does it. It lists the commands
// on offer now that need no arguments. Mod+K opens it (the "palette.show" command).

/** how well `text` matches what was typed (letters in order; runs and word starts count more);
 *  0: it doesn't */
export function match(query: string, text: string): number {
  const q = query.toLowerCase().replace(/\s+/g, ""),
    t = text.toLowerCase();
  if (!q) return 1;
  let score = 0,
    at = -1,
    run = 0;
  for (const ch of q) {
    const i = t.indexOf(ch, at + 1);
    if (i < 0) return 0;
    run = i === at + 1 ? run + 1 : 0;
    score += 1 + run * 2 + (i === 0 || /[\s.\-_]/.test(t[i - 1] ?? "") ? 3 : 0);
    at = i;
  }
  return score;
}

export function mountPalette(root: HTMLElement, commands: CommandRegistry) {
  const input = h("input", {
    type: "text",
    placeholder: "Do what?",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Command",
    role: "combobox",
    "aria-expanded": "true",
    "aria-controls": "zt-palette-list",
  });
  const list = h("div.zt-palette-list", { id: "zt-palette-list", role: "listbox" });
  const note = h("p.zt-hint.zt-palette-note", { hidden: true });
  const box = h("div.zt-palette", { role: "dialog", "aria-label": "Commands" }, input, list, note);
  const veil = h("div.zt-palette-veil", { hidden: true }, box);
  root.append(veil);
  let shown: Command[] = [],
    picked = 0,
    back: HTMLElement | null = null;

  const draw = () => {
    const q = input.value.trim();
    shown = commands
      .list()
      .filter((c) => c.id !== "palette.show" && c.palette !== false && !c.input?.required?.length)
      .map((c) => ({ c, score: Math.max(match(q, c.title) * 2, match(q, describe(c))) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.c.title.localeCompare(b.c.title))
      .map((x) => x.c);
    picked = Math.min(picked, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...(shown.length
        ? shown.map((c, i) => {
            const row = h(
              "div.zt-palette-row",
              {
                role: "option",
                "aria-selected": String(i === picked),
                onmousedown: (e: MouseEvent) => {
                  e.preventDefault();
                  void run(c);
                },
              },
              h("span.zt-palette-title", {}, c.title),
              h("span.zt-palette-about", {}, describe(c)),
              c.keys ? h("kbd", {}, keyLabel(c.keys)) : null,
            );
            return row;
          })
        : [h("p.zt-hint", {}, "Nothing by that name.")]),
    );
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  };

  const hide = () => {
    if (veil.hidden) return;
    veil.hidden = true;
    back?.focus();
    back = null;
  };
  const show = () => {
    if (!veil.hidden) {
      hide();
      return;
    }
    back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.value = "";
    picked = 0;
    note.hidden = true;
    veil.hidden = false;
    draw();
    input.focus();
  };
  const run = async (c: Command) => {
    try {
      await commands.run(c.id);
      hide();
    } catch (e) {
      note.textContent = errorText(e);
      note.hidden = false;
    }
  };

  input.addEventListener("input", () => {
    picked = 0;
    draw();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      picked =
        (picked + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % Math.max(1, shown.length);
      draw();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const choice = shown[picked];
      if (choice) void run(choice);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      hide();
    }
  });
  veil.addEventListener("mousedown", (e) => {
    if (e.target === veil) hide();
  });
  const offChange = commands.events.on("change", () => {
    if (!veil.hidden) draw();
  });
  const offCommand = commands.register({
    id: "palette.show",
    title: "Show commands",
    description: "Find and run a command by name.",
    keys: "Mod+K",
    run: show,
  });
  return () => {
    offChange();
    offCommand();
    veil.remove();
  };
}
