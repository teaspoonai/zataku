import type { Shell } from "../core/shell";
import type { Panel } from "./manager";

/** how a panel sits on the desk: where it was put, or filling the desk */
export type PanelMode = "window" | "fullscreen";

/** where a panel goes: docked along an edge of the desk (panels on the same edge are tabs), or
 *  floating over it. "center" floats in the middle of the free area. */
export type Place = "left" | "right" | "top" | "bottom" | "float" | "center";
export const PLACES: readonly Place[] = ["left", "right", "top", "bottom", "float", "center"];

/** A kind of panel. Plugins register types; the user, a plugin or the agent opens instances. */
export interface PanelType<P = unknown> {
  id: string;
  title: string;
  /** a glyph for its launcher */
  icon?: string;
  /** a launcher in the dock: one instance, shown and hidden from there */
  dock?: boolean;
  /** shown the first time the app runs (dock types) */
  openByDefault?: boolean;
  /** its first size: both when it floats, the one across the edge when it is docked */
  size?: { w: number; h: number };
  /** where it first appears (default "float"); the user moves it from there */
  place?: Place;
  /** instances come back where they were after a reload, like dock panels do. Their mount gets
   *  no params then: it finds what to show by the panel's key (and closes it if that is gone). */
  restores?: boolean;
  /** its own picture, for screenshots (a canvas it renders, say); without one it is drawn from
   *  the page, or cropped from the shared tab */
  capture?(panel: Panel): Promise<CanvasImageSource | Blob>;
  /** build the panel's content into `ctx.body`; the returned function runs when it closes */
  mount(ctx: PanelContext<P>): void | (() => void);
}

export interface PanelContext<P = unknown> {
  panel: Panel;
  body: HTMLElement;
  params: P;
  shell: Shell;
}

export interface OpenOptions<P = unknown> {
  /** names the instance: opening the same key again shows the one that exists.
   *  Defaults to the type's id for dock types, else a new one. */
  key?: string;
  params?: P;
  title?: string;
  mode?: PanelMode;
  /** where to put it, instead of where its type says; moves it if it is already open */
  place?: Place | undefined;
}

/** a rectangle in CSS pixels, from the top left of what it is measured in */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
