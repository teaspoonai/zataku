import {
  createDockview,
  type DockviewApi,
  type DockviewTheme,
  type IDockviewPanel,
} from "dockview";
import { Emitter } from "../core/emitter";
import { h } from "../core/dom";
import type { Shell } from "../core/shell";
import type { Store } from "../core/store";
import {
  PLACES,
  type OpenOptions,
  type PanelMode,
  type PanelType,
  type Place,
  type Rect,
} from "./types";

// The desk: panels over whatever the app shows behind them. The layout itself is Dockview's
// (https://dockview.dev): panels dock around the middle of the desk (several in one place are
// tabs), or float over it; the user drags a tab to move one, and the arrangement is back the next
// time. Only the free package is used: its edge groups look like a side bar with turned tabs, and
// dropping onto an edge to make one is in the paid package, so the four edges here are ordinary
// groups split off the stage, and we remember which group is which edge.
//
// What is ours: panel types and their instances, where a new one first goes, the "stage", and
// what the rest of the app is told.
//
// The stage is the middle of the desk, the part no docked panel covers. It is a Dockview panel
// with no header and nothing in it: see-through, and clicks pass to the backdrop. Its rectangle is
// the free area, which a backdrop can read (area(), the "area" event, --zt-free-* on the root) to
// keep its subject in view.
//
// Content is rendered in Dockview's "always" mode: a panel's element is never re-parented when
// the panel moves, so a frame inside it (an MCP App) keeps running across every move.

const STAGE = "zt:stage";
type Edge = "left" | "right" | "top" | "bottom";
const isEdge = (p: Place): p is Edge =>
  p === "left" || p === "right" || p === "top" || p === "bottom";
const DIRECTION = { left: "left", right: "right", top: "above", bottom: "below" } as const;
const SAVE_MS = 300;

/** a size the agent gave, in pixels */
function pixels(v: unknown, name: string) {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`"${name}" is a number of pixels`);
  return n;
}
const clamp = (v: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(v, hi)));

const theme: DockviewTheme = {
  name: "zataku",
  className: "dockview-theme-zataku",
  dndOverlayMounting: "absolute",
  dndPanelOverlay: "group",
};

/** what panels.layout answers */
export interface DeskLayout {
  desk: { width: number; height: number };
  /** the part no docked panel covers */
  free: { x: number; y: number; width: number; height: number };
  panels: {
    panel: string;
    type: string;
    title: string;
    place: "left" | "right" | "top" | "bottom" | "docked" | "float";
    x: number;
    y: number;
    width: number;
    height: number;
    front?: boolean;
    behind?: boolean;
    expanded?: boolean;
  }[];
  /** dock panels that aren't open */
  closed: { panel: string; title: string }[];
}

export interface PanelEvents extends Record<string, unknown> {
  open: Panel;
  close: Panel;
  /** a type was registered, or a panel opened, closed, moved or changed mode */
  change: void;
  /** the free area changed (see PanelManager.area) */
  area: Rect;
}

/** where a panel was before it filled the desk */
type Spot =
  | { place: "float"; rect: Rect }
  | { place: "group"; id: string; edge?: Edge | undefined }
  | { place: "edge"; edge: Edge };

export class Panel {
  /** the panel's content: `body` and nothing else */
  readonly el: HTMLElement;
  readonly body: HTMLElement;
  /** in its title bar, after the tabs: a type may put its own controls here */
  readonly slot = h("div.zt-panel-slot");
  /** what its title bar shows while it is the tab in front: the slot, its tools, expand */
  readonly bar: HTMLElement;
  private tools = h("div.zt-panel-tools");
  private maxButton: HTMLButtonElement;
  private cleanups: (() => void)[] = [];
  private back: Spot | null = null;
  /** Dockview's side of it (set by the manager as soon as it exists) */
  dv!: IDockviewPanel;
  mode: PanelMode = "window";
  closed = false;

  constructor(
    readonly key: string,
    readonly type: PanelType<any>,
    private manager: PanelManager,
  ) {
    this.maxButton = h("button.zt-icon", {
      type: "button",
      onclick: () => this.setMode(this.mode === "fullscreen" ? "window" : "fullscreen"),
    });
    this.bar = h("div.zt-panel-bar", {}, this.slot, this.tools, this.maxButton);
    this.body = h("div.zt-panel-body");
    this.el = h("section.zt-panel", { "data-type": type.id, "data-key": key }, this.body);
    this.dress();
  }

  get title() {
    return this.dv.title ?? "";
  }
  setTitle(title: string) {
    this.dv.api.setTitle(title);
  }

  /** a button in the title bar, left of expand */
  addTool(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const b = h(
      "button.zt-icon",
      { type: "button", title, "aria-label": title, onclick: onClick },
      label,
    );
    this.tools.append(b);
    return b;
  }

  /** runs when the panel closes */
  onClose(fn: () => void) {
    this.cleanups.push(fn);
  }

  /** fill the desk, or go back to where it was */
  setMode(mode: PanelMode) {
    if (this.mode === mode || this.closed) return;
    if (mode === "fullscreen") {
      this.back = this.manager.spotOf(this);
      this.mode = mode;
      this.manager.fill(this);
    } else {
      this.mode = mode;
      this.manager.put(this, this.back ?? { place: "edge", edge: "right" });
      this.back = null;
    }
    this.dress();
    this.manager.events.emit("change", undefined);
  }

  /** dock it on an edge, or float it */
  place(where: Place) {
    if (this.closed) return;
    this.left();
    this.manager.put(
      this,
      isEdge(where)
        ? { place: "edge", edge: where }
        : { place: "float", rect: this.manager.floatRect(this.type, where === "center") },
    );
    this.manager.events.emit("change", undefined);
  }

  focus() {
    if (!this.closed) this.dv.api.setActive();
  }

  close() {
    if (!this.closed) this.manager.remove(this);
  }

  /** the user moved it while it filled the desk: it is a window again (called by the manager) */
  left() {
    if (this.mode !== "fullscreen") return;
    this.mode = "window";
    this.back = null;
    this.dress();
  }

  /** it is gone from the desk (called by the manager) */
  finish() {
    this.closed = true;
    for (const fn of this.cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        console.error("[zataku] panel cleanup failed", e);
      }
    }
  }

  private dress() {
    const full = this.mode === "fullscreen";
    this.el.classList.toggle("zt-full", full);
    this.maxButton.textContent = full ? "⤡" : "⤢";
    this.maxButton.title = full ? "Restore" : "Expand";
    this.maxButton.setAttribute("aria-label", this.maxButton.title);
  }
}

export class PanelManager {
  readonly events = new Emitter<PanelEvents>();
  /** Dockview itself, for what this class doesn't cover */
  readonly dockview: DockviewApi;
  private types = new Map<string, PanelType<any>>();
  private open_ = new Map<string, Panel>();
  private opening = new Map<string, OpenOptions<any>>();
  private orphans: string[] = [];
  private headers = new Set<() => void>();
  /** over the stage while a tab is dragged: where a drop floats the panel or docks it on an edge */
  private dropEl = h("div.zt-drop", {}, h("div.zt-drop-mark"));
  private stageEl = h("div.zt-stage", {}, this.dropEl);
  private dragged: Panel[] = [];
  private serial = 0;
  private restored = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastArea = "";
  /** the group docked on each edge (it is one while it exists) */
  private edges: Partial<Record<Edge, string>>;
  /** each docked group's size as the user last had it, and what the desk measured then: when the
   *  desk or the set of panels changes, they keep it and the stage takes the difference (Dockview
   *  would share it out between them all) */
  private sizes = new Map<string, { width: number; height: number }>();
  private deskSize = "";
  private reshaped = false;
  private fixing = false;

  constructor(
    private shell: Shell,
    private desk: HTMLElement,
    private store: Store,
  ) {
    this.edges = store.get("edges", {});
    this.dockview = createDockview(desk, {
      theme,
      defaultRenderer: "always",
      floatingGroupBounds: "boundedWithinViewport",
      proportionalLayout: false, // floating panels stay as they are when the window changes; docked ones are kept by keepSizes
      floatingGroupDragHandle: "tabbar",
      createComponent: ({ id, name }) => {
        if (id === STAGE) return { element: this.stageEl, init() {} };
        const panel = this.make(id, name);
        if (panel) return { element: panel.el, init() {} };
        this.orphans.push(id); // from a saved layout, and not something that comes back
        return { element: h("div"), init() {} };
      },
      // a group's title bar ends with the controls of the panel whose tab is in front
      createRightHeaderActionComponent: (group) => {
        const element = h("div.zt-head-actions");
        const draw = () => {
          const p = group.activePanel && this.open_.get(group.activePanel.id);
          element.replaceChildren(...(p ? [p.bar] : []));
        };
        return {
          element,
          init: () => {
            this.headers.add(draw);
            draw();
          },
          dispose: () => {
            this.headers.delete(draw);
          },
        };
      },
    });
    this.addStage();
    this.dockview.onDidAddPanel((dv) => {
      this.reshaped = true;
      const p = this.open_.get(dv.id);
      if (p) p.dv = dv;
    });
    this.dockview.onDidRemovePanel((dv) => {
      this.reshaped = true;
      this.gone(dv.id);
    });
    this.dockview.onDidMovePanel(() => {
      this.reshaped = true;
      this.events.emit("change", undefined); // the user dragged a tab to another group
    });
    this.dockview.onDidActivePanelChange(() => this.events.emit("change", undefined));
    this.dockview.onDidLayoutChange(() => this.settled());
    this.dockview.onDidRemoveGroup((g) => {
      if (Object.values(this.edges).includes(g.id)) this.setEdges(this.withoutGroup(g.id));
    });
    this.wireDrops();
    // Dockview takes the pointer's place at the first move of a floating panel's resize to be the
    // edge itself, so a grab a few pixels off (its handles are wider here, see the stylesheet)
    // would shift the panel by that much. Tell it where the edge is before the pointer moves.
    desk.addEventListener("pointerdown", (e) => {
      const handle = (e.target as Element | null)?.closest?.(
        '.dv-resize-container > [class*="dv-resize-handle-"]',
      );
      if (!handle?.parentElement) return;
      const side = handle.className.replace(/.*dv-resize-handle-/, ""),
        r = handle.parentElement.getBoundingClientRect();
      const clientX = side.includes("left") ? r.left : side.includes("right") ? r.right : e.clientX;
      const clientY = side.includes("top") ? r.top : side.includes("bottom") ? r.bottom : e.clientY;
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          clientX,
          clientY,
          pointerId: e.pointerId,
          bubbles: true,
        }),
      );
    });
    // Dockview lays out for the new size in its own observer; ours goes after it
    new ResizeObserver(() =>
      requestAnimationFrame(() => {
        this.refill();
        this.keepSizes(true);
        this.measure();
      }),
    ).observe(desk);
    new ResizeObserver(() => this.measure()).observe(this.stageEl);

    const dockPanels = () => this.types_().filter((t) => t.dock);
    const named = (args: Record<string, unknown>) => {
      const type = dockPanels().find((t) => t.id === args.panel);
      if (!type)
        throw new Error(
          `no panel "${String(args.panel)}": there is ${[
            ...dockPanels().map((t) => t.id),
            ...this.list()
              .filter((p) => !p.type.dock)
              .map((p) => p.key),
          ]
            .map((k) => `"${k}"`)
            .join(", ")}`,
        );
      return type;
    };
    /** an open panel, by its id (a type's id names its only instance) */
    const opened = (args: Record<string, unknown>) => {
      const key = String(args.panel);
      const p =
        this.open_.get(key) ??
        (() => {
          const all = this.list().filter((x) => x.type.id === key);
          return all.length === 1 ? all[0] : undefined;
        })();
      if (!p)
        throw new Error(
          `no open panel "${key}": open now ${
            this.list()
              .map((x) => `"${x.key}"`)
              .join(", ") || "none"
          }`,
        );
      return p;
    };
    const placed = (args: Record<string, unknown>): Place | undefined => {
      if (args.place === undefined || args.place === null) return undefined;
      if (!PLACES.includes(args.place as Place))
        throw new Error(`no place "${String(args.place)}": it is one of ${PLACES.join(", ")}`);
      return args.place as Place;
    };
    const panelArg = {
      type: "string",
      description: "the panel's id: a panel below, or one that is open (panels.layout lists them)",
    };
    const openArg = {
      type: "string",
      description: "the id of an open panel (panels.layout lists them)",
    };
    const placeArg = {
      type: "string",
      enum: [...PLACES],
      description:
        "where on the desk: docked on an edge (left, right, top, bottom), or floating (float, center). Leave out to keep it where the user has it.",
    };
    const which = () =>
      `Panels: ${dockPanels()
        .map((t) => `${t.id} (${t.title}${this.get(t.id) ? ", open" : ""})`)
        .join("; ")}.`;
    const others = () => {
      const more = this.list().filter((p) => !p.type.dock);
      return more.length
        ? ` Also open: ${more.map((p) => `${p.key} (${p.title})`).join("; ")}.`
        : "";
    };
    shell.commands.register(
      {
        id: "panels.open",
        title: "Open or move a panel",
        description: () =>
          `Show one of the app's panels to the user, optionally saying where; also moves any panel that is open (an app's window, a widget) to another place. ${which()}${others()}`,
        input: {
          type: "object",
          properties: { panel: panelArg, place: placeArg },
          required: ["panel"],
        },
        agent: true,
        run: (args) => {
          const place = placed(args);
          const key = String(args.panel);
          // an open panel that isn't a dock panel: move it (or bring it to the front)
          const open = this.open_.get(key);
          if (open && !open.type.dock) {
            if (place) open.place(place);
            open.focus();
            return place
              ? `The ${open.title} panel is now ${place === "float" || place === "center" ? "floating" : `on the ${place}`}.`
              : `The ${open.title} panel is in front.`;
          }
          const type = named(args);
          this.open(type.id, { place });
          return `The ${type.title} panel is open${place ? ` (${place})` : ""}.`;
        },
      },
      {
        id: "panels.close",
        title: "Close a panel",
        description: () => `Hide one of the app's panels. ${which()}${others()}`,
        input: { type: "object", properties: { panel: openArg }, required: ["panel"] },
        agent: true,
        run: (args) => {
          const p = opened(args),
            title = p.title;
          p.close();
          return `The ${title} panel is closed.`;
        },
      },
      {
        id: "panels.layout",
        title: "Describe the layout",
        description:
          "Where each open panel is and how big, which one the user used last, the part of the screen no panel covers, and the panels that can be opened.",
        agent: true,
        palette: false,
        run: () => this.layout(),
      },
      {
        id: "panels.resize",
        title: "Resize a panel",
        description: () =>
          `Make an open panel wider, narrower, taller or shorter, in CSS pixels. A panel docked on the left or right takes a width, one on the top or bottom a height; a floating one either or both. ${which()}${others()}`,
        input: {
          type: "object",
          properties: {
            panel: openArg,
            width: { type: "number", description: "its new width, in pixels" },
            height: { type: "number", description: "its new height, in pixels" },
          },
          required: ["panel"],
        },
        agent: true,
        run: (args) => {
          const p = opened(args);
          const width = pixels(args.width, "width"),
            height = pixels(args.height, "height");
          if (width === undefined && height === undefined)
            throw new Error("give a width, a height, or both");
          const now = this.resize(p, { width, height });
          return `The ${p.title} panel is ${now.width}×${now.height} pixels.`;
        },
      },
      {
        id: "panels.focus",
        title: "Bring a panel to the front",
        description: () =>
          `Show an open panel in front: the tab in front where it is docked, the window on top where it floats. ${which()}${others()}`,
        input: { type: "object", properties: { panel: openArg }, required: ["panel"] },
        agent: true,
        run: (args) => {
          const p = opened(args);
          p.focus();
          return `The ${p.title} panel is in front.`;
        },
      },
      {
        id: "panels.expand",
        title: "Expand or restore a panel",
        description: () =>
          `Let an open panel fill the screen, or put it back where it was. ${which()}${others()}`,
        input: {
          type: "object",
          properties: {
            panel: openArg,
            expanded: {
              type: "boolean",
              description: "true to fill the screen (the default), false to put it back",
            },
          },
          required: ["panel"],
        },
        agent: true,
        run: (args) => {
          const p = opened(args),
            full = args.expanded !== false;
          p.setMode(full ? "fullscreen" : "window");
          p.focus();
          return full ? `The ${p.title} panel fills the screen.` : `The ${p.title} panel is back.`;
        },
      },
      {
        id: "panels.closeFront",
        title: "Close the front panel",
        description: "Close the panel that was used last.",
        keys: "Mod+Shift+W",
        enabled: () => !!this.front(),
        run: () => {
          this.front()?.close();
        },
      },
      {
        id: "panels.expandFront",
        title: "Expand or restore the front panel",
        description: "Let the panel that was used last fill the desk, or put it back.",
        enabled: () => !!this.front(),
        run: () => {
          const p = this.front();
          p?.setMode(p.mode === "fullscreen" ? "window" : "fullscreen");
        },
      },
      {
        id: "layout.reset",
        title: "Reset the layout",
        description: "Put every open panel back where it first appears.",
        enabled: () => this.list().length > 0,
        run: () => {
          for (const p of this.list()) p.place(p.type.place ?? "float");
        },
      },
      ...(["left", "right", "top", "bottom", "float"] as const).map((place) => ({
        id: `panels.front.${place}`,
        title: place === "float" ? "Float the front panel" : `Dock the front panel: ${place}`,
        description: "Move the panel that was used last.",
        enabled: () => !!this.front(),
        run: () => {
          this.front()?.place(place);
        },
      })),
    );
  }

  register<P>(type: PanelType<P>): () => void {
    if (this.types.has(type.id)) throw new Error(`panel type "${type.id}" is already registered`);
    this.types.set(type.id, type);
    const offCommand = type.dock
      ? this.shell.commands.register({
          id: `panel.${type.id}`,
          title: `${type.title}: show or hide`,
          description: `The ${type.title} panel.`,
          run: () => this.toggle(type.id),
        })
      : () => {};
    this.events.emit("change", undefined);
    // a type registered after the desk was restored (a plugin that loads late) still comes back
    if (this.restored && type.dock && this.wasOpen(type)) this.open(type.id);
    return () => {
      for (const p of this.list()) if (p.type === type) p.close();
      this.types.delete(type.id);
      offCommand();
      this.events.emit("change", undefined);
    };
  }

  types_(): PanelType<any>[] {
    return [...this.types.values()];
  }
  list(): Panel[] {
    return [...this.open_.values()];
  }
  get(key: string): Panel | undefined {
    return this.open_.get(key);
  }
  /** the panel that was used last */
  front(): Panel | undefined {
    const a = this.dockview.activePanel;
    return a ? this.open_.get(a.id) : undefined;
  }

  open<P>(typeId: string, opts: OpenOptions<P> = {}): Panel {
    const type = this.types.get(typeId);
    if (!type) throw new Error(`no panel type "${typeId}"`);
    const key = opts.key ?? (type.dock ? type.id : `${type.id}#${++this.serial}`);
    const existing = this.open_.get(key);
    if (existing) {
      if (opts.place) existing.place(opts.place);
      if (opts.mode) existing.setMode(opts.mode);
      existing.focus();
      return existing;
    }
    const place = opts.place ?? type.place ?? "float";
    const group = isEdge(place) ? this.edgeGroup(place) : undefined;
    const where = !isEdge(place)
      ? { floating: this.bounds(this.floatRect(type, place === "center")) }
      : group
        ? { position: { referenceGroup: group } }
        : {
            position: { referencePanel: STAGE, direction: DIRECTION[place] },
            ...this.across(place, type),
          };
    this.opening.set(key, opts);
    try {
      this.holding(() =>
        this.dockview.addPanel({
          id: key,
          component: type.id,
          title: opts.title ?? type.title,
          ...where,
        } as Parameters<DockviewApi["addPanel"]>[0]),
      );
    } finally {
      this.opening.delete(key);
    }
    const panel = this.open_.get(key)!;
    if (isEdge(place)) this.setEdge(place, panel.dv.group.id);
    this.mount(panel, opts.params);
    if (opts.mode) panel.setMode(opts.mode);
    this.remember();
    this.events.emit("open", panel);
    this.events.emit("change", undefined);
    return panel;
  }

  /** show a dock panel, or hide it if it is open */
  toggle(typeId: string) {
    const p = this.open_.get(typeId);
    if (p) p.close();
    else this.open(typeId);
  }

  close(key: string) {
    this.open_.get(key)?.close();
  }

  /** bring the desk back as it was left (the first time: the dock panels open by default) */
  restore() {
    const saved = this.store.get<unknown>("layout", null);
    let loaded = false;
    if (saved && this.open_.size === 0) {
      try {
        this.dockview.fromJSON(saved as Parameters<DockviewApi["fromJSON"]>[0]);
        loaded = true;
      } catch (e) {
        console.warn("[zataku] the saved layout didn't load; starting from the default one", e);
        this.dockview.clear();
        this.open_.clear();
        this.setEdges({});
      }
      for (const id of this.orphans.splice(0)) {
        const dv = this.dockview.getPanel(id);
        if (dv) this.dockview.removePanel(dv);
      }
      for (const p of this.list()) {
        p.dv = this.dockview.getPanel(p.key)!;
        this.mount(p, undefined);
        this.events.emit("open", p);
      }
    }
    this.addStage();
    this.restored = true;
    if (!loaded)
      for (const type of this.types.values())
        if (type.dock && this.wasOpen(type)) this.open(type.id);
    this.events.emit("change", undefined);
  }

  /** Where each open panel is: what the agent reads (panels.layout). Rectangles are in CSS pixels
   *  from the desk's top left; `place` is the edge it is docked on, "docked" in a group that is
   *  no edge of its own (the user split one), or "float"; `behind` is a tab another one covers. */
  layout(): DeskLayout {
    const o = this.desk.getBoundingClientRect(),
      front = this.front();
    const a = this.area(),
      root = this.shell.root.getBoundingClientRect();
    return {
      desk: { width: Math.round(o.width), height: Math.round(o.height) },
      free: {
        x: Math.round(a.x + root.left - o.left),
        y: Math.round(a.y + root.top - o.top),
        width: Math.round(a.w),
        height: Math.round(a.h),
      },
      panels: this.list().map((p) => {
        const r = this.frameOf(p);
        const spot = this.spotOf(p);
        return {
          panel: p.key,
          type: p.type.id,
          title: p.title,
          place:
            spot.place === "float"
              ? "float"
              : spot.place === "group"
                ? (spot.edge ?? "docked")
                : spot.edge,
          x: Math.round(r.left - o.left),
          y: Math.round(r.top - o.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
          ...(p === front ? { front: true } : {}),
          ...(p.dv.group.activePanel?.id !== p.key ? { behind: true } : {}),
          ...(p.mode === "fullscreen" ? { expanded: true } : {}),
        };
      }),
      closed: this.types_()
        .filter((t) => t.dock && !this.open_.has(t.id))
        .map((t) => ({ panel: t.id, title: t.title })),
    };
  }

  /** Make a panel this size. Docked, it changes across its edge only (the middle of the desk
   *  takes the difference, the other docked panels keep theirs); floating, it keeps its corner. */
  resize(panel: Panel, size: { width?: number | undefined; height?: number | undefined }) {
    if (panel.mode === "fullscreen") panel.setMode("window");
    const group = panel.dv.group,
      W = this.desk.clientWidth,
      H = this.desk.clientHeight;
    if (group.api.location.type === "floating") {
      const r = (this.spotOf(panel) as { rect: Rect }).rect;
      const w = clamp(size.width ?? r.w, 200, W),
        ht = clamp(size.height ?? r.h, 120, H);
      this.dockview.addFloatingGroup(
        group,
        this.bounds({ x: Math.min(r.x, W - w), y: Math.min(r.y, H - ht), w, h: ht }),
      );
    } else {
      const spot = this.spotOf(panel);
      const edge = spot.place === "group" ? spot.edge : undefined;
      const across = (
        edge ? (edge === "left" || edge === "right" ? ["width"] : ["height"]) : ["width", "height"]
      ) as ("width" | "height")[];
      const want: { width?: number; height?: number } = {};
      if (across.includes("width") && size.width !== undefined)
        want.width = clamp(size.width, 160, W * 0.9);
      if (across.includes("height") && size.height !== undefined)
        want.height = clamp(size.height, 100, H * 0.9);
      if (want.width === undefined && want.height === undefined)
        throw new Error(
          `the ${panel.title} panel is docked on the ${edge}: it takes a ${across[0]}`,
        );
      this.holding(() => group.api.setSize(want), group.id);
    }
    this.events.emit("change", undefined);
    const now = this.frameOf(panel);
    return { width: Math.round(now.width), height: Math.round(now.height) };
  }

  /** the box a panel's group takes on the desk. A floating group's own element is laid out a frame
   *  later than its window, so that is read from the window: the size it was given, border and all. */
  private frameOf(panel: Panel): { left: number; top: number; width: number; height: number } {
    const g = panel.dv.group.element;
    const win =
      panel.dv.group.api.location.type === "floating"
        ? g.closest<HTMLElement>(".dv-resize-container")
        : null;
    return (win ?? g).getBoundingClientRect();
  }

  /** the part of the desk no docked panel covers, in the root's coordinates */
  area(): Rect {
    const r = this.stageEl.getBoundingClientRect(),
      o = this.shell.root.getBoundingClientRect();
    return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
  }

  // ------------------------------------------------------------------ for Panel

  remove(panel: Panel) {
    this.dockview.removePanel(panel.dv);
  }

  spotOf(panel: Panel): Spot {
    const group = panel.dv.group;
    if (group.api.location.type !== "floating")
      return {
        place: "group",
        id: group.id,
        edge: (Object.keys(this.edges) as Edge[]).find((e) => this.edges[e] === group.id),
      };
    const r = this.frameOf(panel),
      o = this.desk.getBoundingClientRect();
    return {
      place: "float",
      rect: { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height },
    };
  }

  put(panel: Panel, spot: Spot) {
    this.holding(() => this.putNow(panel, spot));
  }

  private putNow(panel: Panel, spot: Spot) {
    if (spot.place === "group") {
      const group = this.dockview.getGroup(spot.id);
      if (group && group.api.location.type === "grid") {
        if (panel.dv.group.id !== group.id)
          panel.dv.api.moveTo({ group: group as IDockviewPanel["group"], position: "center" });
        panel.focus();
        return;
      }
      spot = { place: "edge", edge: spot.edge ?? "right" };
    }
    if (spot.place === "float") this.dockview.addFloatingGroup(panel.dv, this.bounds(spot.rect));
    else {
      const id = this.edgeGroup(spot.edge);
      if (id && panel.dv.group.id === id) {
        panel.focus();
        return;
      }
      if (id)
        panel.dv.api.moveTo({
          group: this.dockview.getGroup(id) as IDockviewPanel["group"],
          position: "center",
        });
      else {
        panel.dv.api.moveTo({ group: this.dockview.getPanel(STAGE)!.group, position: spot.edge });
        this.setEdge(spot.edge, panel.dv.group.id);
        panel.dv.group.api.setSize(this.across(spot.edge, panel.type, true));
      }
    }
    panel.focus();
  }

  /** a floating group the size of the desk */
  fill(panel: Panel) {
    this.dockview.addFloatingGroup(panel.dv, {
      x: 0,
      y: 0,
      width: this.desk.clientWidth,
      height: this.desk.clientHeight,
    });
    panel.focus();
  }

  floatRect(type: PanelType<any>, centered: boolean): Rect {
    const a = this.area(),
      o = this.desk.getBoundingClientRect(),
      root = this.shell.root.getBoundingClientRect();
    const W = this.desk.clientWidth,
      H = this.desk.clientHeight;
    const w = Math.min(type.size?.w ?? 380, Math.max(200, W - 24)),
      ht = Math.min(type.size?.h ?? 460, Math.max(160, H - 24));
    const floating = this.list().filter((p) => p.dv?.group.api.location.type === "floating").length;
    const step = (floating % 6) * 28; // a new window isn't hidden under the last
    const ax = a.x + root.left - o.left,
      ay = a.y + root.top - o.top; // the free area, from the desk's corner
    const x = ax + (centered ? (a.w - w) / 2 : Math.min(48, Math.max(12, (a.w - w) / 2))) + step;
    const y = ay + (centered ? (a.h - ht) / 2 : Math.min(48, Math.max(12, (a.h - ht) / 2))) + step;
    return { x: Math.max(0, Math.min(x, W - w)), y: Math.max(0, Math.min(y, H - ht)), w, h: ht };
  }

  // ------------------------------------------------------------------ inside

  private bounds(r: Rect) {
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.w),
      height: Math.round(r.h),
    };
  }

  /** the group docked on an edge, if there is one */
  private edgeGroup(edge: Edge): string | undefined {
    const id = this.edges[edge],
      group = id ? this.dockview.getGroup(id) : undefined;
    return group && group.api.location.type === "grid" ? id : undefined;
  }

  /** a group is one edge at most (ids are used again once a group is gone) */
  private setEdge(edge: Edge, id: string) {
    this.setEdges({ ...this.withoutGroup(id), [edge]: id });
  }
  private withoutGroup(id: string) {
    return Object.fromEntries(Object.entries(this.edges).filter(([, g]) => g !== id)) as Partial<
      Record<Edge, string>
    >;
  }
  private setEdges(edges: Partial<Record<Edge, string>>) {
    this.edges = edges;
    this.store.set("edges", edges);
  }

  /** a docked panel's first size across its edge */
  private across(
    edge: Edge,
    type: PanelType<any>,
    forSetSize = false,
  ): { initialWidth?: number; initialHeight?: number; width?: number; height?: number } {
    const side = edge === "left" || edge === "right";
    const size = side
      ? Math.min(type.size?.w ?? 380, this.desk.clientWidth * 0.6 || Infinity)
      : Math.min(type.size?.h ?? 280, this.desk.clientHeight * 0.6 || Infinity);
    return forSetSize
      ? side
        ? { width: size }
        : { height: size }
      : side
        ? { initialWidth: size }
        : { initialHeight: size };
  }

  private addStage() {
    let stage = this.dockview.getPanel(STAGE);
    if (!stage)
      stage = this.dockview.addPanel({
        id: STAGE,
        component: STAGE,
        title: "",
        renderer: "onlyWhenVisible",
      });
    stage.group.header.hidden = true;
    stage.group.locked = "no-drop-target";
    stage.group.element.classList.add("zt-stage-group");
  }

  /** a panel for Dockview to show: one being opened, or a dock panel coming back from a saved layout */
  private make(key: string, typeId: string): Panel | null {
    const type = this.types.get(typeId);
    if (!type || this.open_.has(key)) return null;
    if (!this.opening.has(key) && !(type.dock && key === type.id) && !type.restores) return null;
    const panel = new Panel(key, type, this);
    this.open_.set(key, panel);
    return panel;
  }

  private mount(panel: Panel, params: unknown) {
    try {
      const cleanup = panel.type.mount({ panel, body: panel.body, params, shell: this.shell });
      if (cleanup) panel.onClose(cleanup);
    } catch (e) {
      panel.body.append(
        h(
          "p.zt-error",
          {},
          `This panel failed to open: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
      console.error(`[zataku] panel "${panel.type.id}" failed to mount`, e);
    }
  }

  /** Dockview removed a panel: the user closed its tab, or we asked */
  private gone(key: string) {
    const panel = this.open_.get(key);
    if (!panel) return;
    this.open_.delete(key);
    panel.finish();
    this.remember();
    this.events.emit("close", panel);
    this.events.emit("change", undefined);
  }

  /** the layout changed, by the user's hand or ours */
  private settled() {
    for (const p of this.list())
      if (p.mode === "fullscreen" && p.dv.group.api.location.type !== "floating") p.left();
    for (const draw of this.headers) draw();
    this.keepSizes();
    this.measure();
    if (!this.restored) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), SAVE_MS);
  }

  // Dockview takes drops on panels. The stage is ours (it refuses them there, and making an edge by
  // dropping on one is in the paid package): a tab or a title bar dropped in the middle of the
  // stage floats there, and near one of its sides docks on that edge.
  private wireDrops() {
    const el = this.dropEl,
      doc = el.ownerDocument;
    const start = (panels: (IDockviewPanel | undefined)[]) => {
      this.dragged = panels.map((dv) => dv && this.open_.get(dv.id)).filter((p): p is Panel => !!p);
      // after the drag has begun: a change under the pointer in the same turn can cancel it
      if (this.dragged.length)
        setTimeout(() => {
          if (this.dragged.length) el.classList.add("zt-on");
        }, 0);
    };
    const end = () => {
      this.dragged = [];
      el.classList.remove("zt-on");
      delete el.dataset.zone;
    };
    this.dockview.onWillDragPanel((e) => start([e.panel]));
    this.dockview.onWillDragGroup((e) => start(e.group.panels));
    doc.addEventListener("dragend", end, true);
    doc.addEventListener("drop", () => setTimeout(end, 0), true);
    const zone = (e: DragEvent): Place => {
      const r = el.getBoundingClientRect(),
        x = e.clientX - r.left,
        y = e.clientY - r.top;
      const mx = Math.min(110, r.width * 0.22),
        my = Math.min(110, r.height * 0.22);
      const near = [
        { z: "left" as const, d: x / mx },
        { z: "right" as const, d: (r.width - x) / mx },
        { z: "top" as const, d: y / my },
        { z: "bottom" as const, d: (r.height - y) / my },
      ].sort((a, b) => a.d - b.d)[0]!;
      return near.d < 1 ? near.z : "float";
    };
    el.addEventListener("dragover", (e) => {
      if (!this.dragged.length) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      el.dataset.zone = zone(e);
    });
    el.addEventListener("dragleave", () => {
      delete el.dataset.zone;
    });
    el.addEventListener("drop", (e) => {
      const panels = this.dragged,
        where = zone(e);
      if (!panels.length) return;
      e.preventDefault();
      e.stopPropagation();
      end();
      const desk = this.desk.getBoundingClientRect(),
        first = panels[0]!;
      const w = Math.min(first.type.size?.w ?? 380, desk.width - 24),
        ht = Math.min(first.type.size?.h ?? 460, desk.height - 24);
      // floating: its title bar lands under the pointer
      const rect = {
        x: Math.max(0, Math.min(e.clientX - desk.left - 60, desk.width - w)),
        y: Math.max(0, Math.min(e.clientY - desk.top - 16, desk.height - ht)),
        w,
        h: ht,
      };
      // after the drag is over: Dockview is still finishing it
      setTimeout(() => {
        for (const [i, p] of panels.entries()) {
          if (p.closed) continue;
          p.left();
          if (isEdge(where)) this.put(p, { place: "edge", edge: where });
          else if (i === 0) this.put(p, { place: "float", rect });
          else this.put(p, { place: "group", id: first.dv.group.id });
        }
        this.events.emit("change", undefined);
      }, 0);
    });
  }

  private keepSizes(resized = false) {
    if (this.fixing) return;
    const desk = `${this.desk.clientWidth}x${this.desk.clientHeight}`;
    if (!resized && this.deskSize && desk !== this.deskSize) return; // mid-resize: the observer's turn comes
    const docked = this.docked();
    if (this.reshaped || resized) {
      const [oldW = 0, oldH = 0] = this.deskSize.split("x").map(Number);
      this.restoreSizes(docked, this.sizes, oldW, oldH);
    }
    this.reshaped = false;
    this.deskSize = desk;
    this.sizes = new Map(docked.map((g) => [g.id, { width: g.api.width, height: g.api.height }]));
  }

  private docked() {
    return this.dockview.groups.filter(
      (g) => g.api.location.type === "grid" && !g.element.classList.contains("zt-stage-group"),
    );
  }

  /** Add or move a panel, and keep the docked panels that were there at their sizes. Dockview
   *  makes room for a new docked group by squeezing its neighbours (down to their minimum), and
   *  reports the layout only later, when the squeezed sizes look like the ones to keep. So the
   *  sizes are read before and put back straight after, while it is still known which is which. */
  private holding<T>(fn: () => T, except?: string): T {
    const before = new Map(
      this.docked()
        .filter((g) => g.id !== except)
        .map((g) => [g.id, { width: g.api.width, height: g.api.height }]),
    );
    const deskW = this.desk.clientWidth,
      deskH = this.desk.clientHeight;
    const out = fn();
    const docked = this.docked();
    this.restoreSizes(docked, before, deskW, deskH);
    this.reshaped = false;
    this.deskSize = `${deskW}x${deskH}`;
    this.sizes = new Map(docked.map((g) => [g.id, { width: g.api.width, height: g.api.height }]));
    return out;
  }

  /** put docked groups back at these sizes, across their split only (a group that spanned the
   *  desk one way still does); the middle of the desk takes the difference */
  private restoreSizes(
    docked: ReturnType<PanelManager["docked"]>,
    sizes: Map<string, { width: number; height: number }>,
    deskW: number,
    deskH: number,
  ) {
    if (this.fixing) return;
    this.fixing = true;
    try {
      // setting one moves its neighbour, which may be another docked group: go round until they hold
      for (let pass = 0, moved = true; moved && pass < 4; pass++) {
        moved = false;
        for (const g of docked) {
          const was = sizes.get(g.id);
          if (!was) continue;
          if (was.width < deskW - 2 && was.width !== g.api.width) {
            g.api.setSize({ width: was.width });
            moved = true;
          }
          if (was.height < deskH - 2 && was.height !== g.api.height) {
            g.api.setSize({ height: was.height });
            moved = true;
          }
        }
      }
    } finally {
      this.fixing = false;
    }
  }

  /** panels that fill the desk follow its size */
  private refill() {
    for (const p of this.list()) if (p.mode === "fullscreen") this.fill(p);
  }

  private measure() {
    const a = this.area(),
      key = `${a.x},${a.y},${a.w},${a.h}`;
    if (key === this.lastArea) return;
    this.lastArea = key;
    const st = this.shell.root.style;
    st.setProperty("--zt-free-x", `${a.x}px`);
    st.setProperty("--zt-free-y", `${a.y}px`);
    st.setProperty("--zt-free-w", `${a.w}px`);
    st.setProperty("--zt-free-h", `${a.h}px`);
    this.events.emit("area", a);
  }

  private save() {
    this.saveTimer = null;
    if (this.list().some((p) => p.mode === "fullscreen")) return; // what is saved is where things go back to
    try {
      this.store.set("layout", this.dockview.toJSON());
    } catch (e) {
      console.warn("[zataku] the layout wasn't saved", e);
    }
  }

  private wasOpen(type: PanelType<any>) {
    const saved = this.store.get<string[] | null>("open", null);
    return saved ? saved.includes(type.id) && !this.open_.has(type.id) : !!type.openByDefault;
  }

  private remember() {
    if (!this.restored) return;
    this.store.set(
      "open",
      this.list()
        .filter((p) => p.type.dock)
        .map((p) => p.type.id),
    );
  }
}
