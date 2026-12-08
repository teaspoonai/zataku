import { Emitter, type Unsubscribe } from "./emitter";

// Commands: everything the app can be asked to do, by name. A plugin registers what it brings;
// the same command is then reachable from the palette, from a key, from other code
// (shell.commands.run), and, when it says so, from the agent (the bridge offers it as a tool).
// A command describes itself: the title and description shown in the palette are the ones the
// agent reads.

export interface Command {
  /** dotted, the plugin first: "chat.newSession" */
  id: string;
  title: string;
  /** what it does, in a sentence; may depend on the moment (what can be opened now) */
  description?: string | (() => string);
  /** its key: "Mod+K", "Mod+Shift+P", "Escape" (Mod is Ctrl, or ⌘ on a Mac) */
  keys?: string;
  /** a JSON Schema (an object) for its arguments; without one it takes none */
  input?: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** the agent may run it */
  agent?: boolean;
  /** false: not in the palette (something only the agent asks, such as a description) */
  palette?: boolean;
  /** false: not offered now (hidden from the palette, refused when run) */
  enabled?: () => boolean;
  run(args: Record<string, unknown>): unknown | Promise<unknown>;
}

export interface CommandEvents extends Record<string, unknown> {
  /** a command was registered or removed */
  change: void;
  /** a command starts to run; `by` says who asked ("agent" when it came through the bridge) */
  run: { id: string; by: string };
  /** it finished (or failed) */
  ran: { id: string; by: string; ok: boolean };
}

export interface RunOptions {
  /** who asked: "user" (the default) or "agent" */
  by?: string;
}

export class CommandRegistry {
  readonly events = new Emitter<CommandEvents>();
  private commands = new Map<string, Command>();

  register(...commands: Command[]): Unsubscribe {
    for (const c of commands) {
      if (this.commands.has(c.id)) throw new Error(`command "${c.id}" is already registered`);
      this.commands.set(c.id, c);
    }
    this.events.emit("change", undefined);
    return () => {
      for (const c of commands) if (this.commands.get(c.id) === c) this.commands.delete(c.id);
      this.events.emit("change", undefined);
    };
  }

  get(id: string) {
    return this.commands.get(id);
  }
  /** the commands on offer now */
  list(): Command[] {
    return [...this.commands.values()].filter((c) => c.enabled?.() ?? true);
  }

  async run(
    id: string,
    args: Record<string, unknown> = {},
    opts: RunOptions = {},
  ): Promise<unknown> {
    const c = this.commands.get(id);
    if (!c) throw new Error(`no command "${id}"`);
    if (c.enabled && !c.enabled()) throw new Error(`"${c.title}" isn't available now`);
    for (const key of c.input?.required ?? [])
      if (args[key] === undefined) throw new Error(`"${c.title}" needs "${key}"`);
    const by = opts.by ?? "user";
    this.events.emit("run", { id, by });
    let ok = false;
    try {
      const out = await c.run(args);
      ok = true;
      return out;
    } finally {
      this.events.emit("ran", { id, by, ok });
    }
  }

  /** run the command bound to this key press, if there is one; true when it was handled */
  handleKey(e: KeyboardEvent): boolean {
    const pressed = keyOf(e);
    if (!pressed) return false;
    // plain keys belong to whatever is being typed in; chords and Escape work everywhere
    const typing =
      e.target instanceof HTMLElement &&
      (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
    if (typing && !/^(Mod|Alt)\+/.test(pressed) && pressed !== "Escape") return false;
    const c = this.list().find(
      (x) => x.keys && normalizeKeys(x.keys) === pressed && !x.input?.required?.length,
    );
    if (!c) return false;
    e.preventDefault();
    void this.run(c.id).catch((err) => console.error(`[zataku] command "${c.id}" failed`, err));
    return true;
  }
}

export function describe(c: Command): string {
  return typeof c.description === "function" ? c.description() : (c.description ?? "");
}

const MODIFIERS = ["Mod", "Alt", "Shift"];

/** "shift+mod+k" -> "Mod+Shift+K" */
export function normalizeKeys(keys: string): string {
  const parts = keys
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const key =
    parts.filter((p) => !MODIFIERS.some((m) => m.toLowerCase() === p.toLowerCase())).pop() ?? "";
  const mods = MODIFIERS.filter((m) => parts.some((p) => p.toLowerCase() === m.toLowerCase()));
  return [...mods, key.length === 1 ? key.toUpperCase() : key].join("+");
}

/** the chord a key event is, in the same form; "" for a modifier on its own */
export function keyOf(e: KeyboardEvent): string {
  if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return "";
  const key = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return [
    e.ctrlKey || e.metaKey ? "Mod" : "",
    e.altKey ? "Alt" : "",
    e.shiftKey && (e.key.length > 1 || e.ctrlKey || e.metaKey || e.altKey) ? "Shift" : "",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

/** how a key reads on this machine: "⌘K" or "Ctrl+K" */
export function keyLabel(keys: string, mac = /Mac|iPhone|iPad/.test(navigator.platform)): string {
  const k = normalizeKeys(keys);
  return mac
    ? k.replace("Mod+", "⌘").replace("Alt+", "⌥").replace("Shift+", "⇧")
    : k.replace("Mod", "Ctrl");
}
