import { Emitter } from "./emitter";
import { h } from "./dom";
import { createStore, type Store } from "./store";
import { PanelManager } from "../panels/manager";
import { mountDock } from "../panels/dock";
import { AgentHub } from "../agent/hub";
import { CommandRegistry } from "./commands";
import { mountPalette } from "./palette";
import { ThemeManager } from "../theme/manager";
import { Questions } from "./questions";
import { SettingsRegistry } from "./settings";
import { ScreenCapture } from "../capture/screen";

// The shell: what every app built on this has. A root element with three layers,
//   backdrop   whatever the app shows behind everything (a 3D stage, a video, nothing)
//   desk       the panels
//   dock       the panels' launchers
// and the services plugins work with: panels, agents, commands, themes, a store. An app is the shell plus plugins:
//
//   const shell = createShell(document.getElementById("app")!);
//   await shell.use(chat(), openclaw(), myStage());
//   shell.start();
//
// A plugin registers what it brings (panel types, agent connections, commands) in setup(). Plugins don't
// import each other: they meet through the shell.

export interface Plugin {
  id: string;
  /** register panel types, agents, listeners. The returned function undoes it. */
  setup(shell: Shell): void | (() => void) | Promise<void | (() => void)>;
}

export interface ShellOptions {
  /** the prefix settings are stored under (default "zataku"): two apps on one origin keep apart */
  storageKey?: string;
  /** the host's name and version, given to apps and agents that ask who they run in */
  name?: string;
  version?: string;
}

export interface ShellEvents extends Record<string, unknown> {
  /** start() ran: every plugin is set up and the desk is restored */
  ready: void;
}

export class Shell {
  readonly events = new Emitter<ShellEvents>();
  readonly store: Store;
  readonly commands = new CommandRegistry();
  readonly panels: PanelManager;
  readonly agents: AgentHub;
  readonly themes: ThemeManager;
  /** questions the app asks the user (the chat shows them) */
  readonly questions = new Questions();
  /** sections plugins add to the Settings panel */
  readonly settings = new SettingsRegistry();
  /** screenshots, for the agent */
  readonly screen: ScreenCapture;
  readonly backdrop: HTMLElement;
  readonly desk: HTMLElement;
  readonly dock: HTMLElement;
  readonly info: { name: string; version: string };
  private plugins = new Map<string, (() => void) | void>();

  constructor(
    readonly root: HTMLElement,
    opts: ShellOptions = {},
  ) {
    this.info = { name: opts.name ?? "Zataku", version: opts.version ?? "0.1.0" };
    this.store = createStore(opts.storageKey ?? "zataku");
    this.backdrop = h("div.zt-backdrop");
    this.desk = h("div.zt-desk");
    this.dock = h("nav.zt-dock", { "aria-label": "Panels" });
    root.classList.add("zt-root");
    this.themes = new ThemeManager(root, this.store.scope("themes"), this.commands);
    root.replaceChildren(this.backdrop, this.desk, this.dock);
    this.panels = new PanelManager(this, this.desk, this.store.scope("panels"));
    this.agents = new AgentHub(this.store.scope("agents"));
    this.screen = new ScreenCapture(this, this.store.scope("screen"));
    mountDock(this.dock, this.panels);
    mountPalette(root, this.commands);
    // keys reach commands wherever the focus is inside the app (not inside an app's frame: that is
    // another document)
    root.ownerDocument.addEventListener("keydown", (e) => {
      if (!e.defaultPrevented) this.commands.handleKey(e);
    });
  }

  async use(...plugins: Plugin[]): Promise<this> {
    for (const p of plugins) {
      if (this.plugins.has(p.id)) throw new Error(`plugin "${p.id}" is already in use`);
      this.plugins.set(p.id, await p.setup(this));
    }
    return this;
  }

  /** after the plugins: bring the desk back as it was left */
  start() {
    this.panels.restore();
    this.events.emit("ready", undefined);
  }

  /** each plugin's own settings */
  storeFor(pluginId: string): Store {
    return this.store.scope(`plugin.${pluginId}`);
  }
}

export function createShell(root: HTMLElement, opts?: ShellOptions): Shell {
  return new Shell(root, opts);
}
