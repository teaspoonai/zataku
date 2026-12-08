import { Emitter, type Unsubscribe } from "./emitter";

// Sections a plugin adds to the Settings panel (the chat draws them, after the app's own and
// before the agents'): widgets' allowed sources, say.

export interface SettingsSection {
  id: string;
  title: string;
  /** build the section's content into `el`; the returned function runs when it is taken down */
  mount(el: HTMLElement): void | (() => void);
}

export class SettingsRegistry {
  readonly events = new Emitter<{ change: void }>();
  private sections: SettingsSection[] = [];

  add(section: SettingsSection): Unsubscribe {
    this.sections.push(section);
    this.events.emit("change", undefined);
    return () => {
      this.sections = this.sections.filter((s) => s !== section);
      this.events.emit("change", undefined);
    };
  }

  list(): readonly SettingsSection[] {
    return this.sections;
  }
}
