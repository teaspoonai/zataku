import { AppView } from "../apps/view";
import type { McpUiDisplayMode } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { Shell } from "../core/shell";
import type { AgentConnection, AppRef } from "../agent/types";
import type { Panel } from "../panels/manager";

// The app views of a conversation, and where each one is: in the chat log where its tool call
// was (inline), or in a panel of its own (pip; fullscreen when that panel is expanded). The user
// moves one with the buttons on its card; the app can ask too (ui/request-display-mode).

export const APP_PANEL = "app";

export interface AppEntry {
  key: string;
  app: AppRef;
  view: AppView;
  /** its place in the chat log (null once the message is gone) */
  home: HTMLElement | null;
  panel: Panel | null;
  started: boolean;
}

export class AppViews {
  private entries = new Map<string, AppEntry>();
  /** something moved: the chat redraws its cards */
  onChange: () => void = () => {};

  constructor(private shell: Shell) {
    // running apps follow the theme
    shell.themes.events.on("change", () => {
      for (const e of this.entries.values()) if (e.started) e.view.refresh();
    });
  }

  /** the entry for an app of this agent, made on first use; null when the agent can't show apps */
  entry(agent: AgentConnection, app: AppRef): AppEntry | null {
    const key = `${agent.id}/${app.id}`; // readable: it is the panel's id the agent sees
    const existing = this.entries.get(key);
    if (existing) return existing;
    if (!agent.appBackend) return null;
    const entry: AppEntry = {
      key,
      app,
      home: null,
      panel: null,
      started: false,
      view: null as unknown as AppView,
    };
    entry.view = new AppView(agent.appBackend(app), {
      title: app.title,
      host: this.shell.info,
      styles: () => this.shell.themes.appStyles(),
      display: "inline",
      availableDisplayModes: ["inline", "pip", "fullscreen"],
      preferredHeight: app.preferredHeight,
      onMessage: (text) => agent.send(text),
      onRequestDisplayMode: (mode) => this.show(entry, mode),
    });
    this.entries.set(key, entry);
    return entry;
  }

  /** load it the first time it is seen */
  start(entry: AppEntry) {
    if (entry.started) return;
    entry.started = true;
    void entry.view.start();
  }

  /** show it inline, in a panel, or filling the desk; returns the mode it ends up in */
  show(entry: AppEntry, mode: McpUiDisplayMode): McpUiDisplayMode {
    if (mode === "inline") {
      if (!entry.home) return this.modeOf(entry); // its message is gone: it stays where it is
      const panel = entry.panel;
      entry.panel = null;
      entry.view.moveTo(entry.home);
      entry.view.setDisplay("inline");
      panel?.close();
    } else {
      if (!entry.panel) {
        // the panel's mount (below) takes the view
        this.shell.panels.open<AppEntry>(APP_PANEL, {
          key: `app:${entry.key}`,
          title: entry.app.title,
          params: entry,
          mode: mode === "fullscreen" ? "fullscreen" : "window",
        });
      } else {
        entry.panel.setMode(mode === "fullscreen" ? "fullscreen" : "window");
        entry.panel.focus();
      }
      entry.view.setDisplay(this.modeOf(entry));
    }
    this.onChange();
    return this.modeOf(entry);
  }

  modeOf(entry: AppEntry): McpUiDisplayMode {
    return !entry.panel ? "inline" : entry.panel.mode === "fullscreen" ? "fullscreen" : "pip";
  }

  /** the app panel type's mount */
  mountPanel(entry: AppEntry, panel: Panel, body: HTMLElement) {
    entry.panel = panel;
    body.classList.add("zt-app-panel");
    panel.addTool("⇲", "Back into the chat", () => {
      if (entry.home) this.show(entry, "inline");
      else panel.close();
    });
    entry.view.moveTo(body);
    this.start(entry);
    const off = this.shell.panels.events.on("change", () => {
      if (entry.panel === panel && !panel.closed) entry.view.setDisplay(this.modeOf(entry));
    });
    return () => {
      off();
      if (entry.panel !== panel) return; // sent back inline: already moved
      entry.panel = null;
      if (entry.home) {
        entry.view.moveTo(entry.home);
        entry.view.setDisplay("inline");
        this.onChange();
      } else this.drop(entry);
    };
  }

  /** the log no longer has these apps' messages: the ones not in a panel go */
  keep(keys: Set<string>) {
    for (const e of Array.from(this.entries.values())) {
      if (keys.has(e.key)) continue;
      e.home = null;
      if (!e.panel) this.drop(e);
    }
  }

  private drop(entry: AppEntry) {
    this.entries.delete(entry.key);
    void entry.view.destroy();
  }
}
