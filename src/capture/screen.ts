import { Emitter, type Unsubscribe } from "../core/emitter";
import type { Shell } from "../core/shell";
import type { Store } from "../core/store";
import type { Panel } from "../panels/manager";

// Screenshots of the app, for the agent to look at: the whole app, the backdrop, or one panel.
// A browser makes a page work for a picture of itself, so there are three ways, tried in turn:
//
//   1. the thing's own picture: a backdrop that registers one (setBackdrop: a 3D stage renders
//      its frame), a panel type with `capture`. Exact, and only that thing.
//   2. the tab, when the user has shared it (shareTab, once a session: the browser asks, and
//      shows that it is being shared). The real pixels, apps and widgets included, cropped.
//   3. the page drawn again from its DOM (modern-screenshot). No prompt, but what is in another
//      origin's frame (an MCP App, a widget) comes out blank, and the agent is told so.
//
// The agent asks with `screen.capture {target}`; whether it may is the user's setting: ask each
// time (the default), allow, or never. Asking puts the question in the chat, where the user can
// also share the tab. A panel that was captured flashes, so it is never done unseen.

export type CaptureSource = CanvasImageSource | Blob;

export interface Shot {
  /** base64, no prefix */
  data: string;
  mimeType: string;
  width: number;
  height: number;
  /** how it was taken */
  how: "own" | "tab" | "page";
  /** what the picture leaves out, if anything */
  note?: string;
}

export type ScreenPolicy = "ask" | "allow" | "never";

const MAX = 1280;
const QUALITY = 0.82;

export class ScreenCapture {
  readonly events = new Emitter<{ sharing: void; policy: void }>();
  private backdrop: (() => Promise<CaptureSource>) | null = null;
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;

  constructor(
    private shell: Shell,
    private store: Store,
  ) {
    shell.commands.register({
      id: "screen.capture",
      title: "Take a screenshot",
      description: () => {
        const open = shell.panels
          .list()
          .filter((p) => p.dv.group.activePanel?.id === p.key)
          .map((p) => `"${p.key}" (${p.title})`);
        return (
          "See what the user sees: a picture of the whole app, of its background, or of one panel. " +
          `target: "app", "backdrop", or an open panel's id${open.length ? ` (in front now: ${open.join(", ")})` : ""}. ` +
          (this.policy === "never"
            ? "The user has turned this off."
            : this.policy === "ask"
              ? "The user is asked each time, so it may take a moment or be refused."
              : "") +
          " Use it to check something you made or changed (a widget, a layout), or when the user asks what is on their screen."
        );
      },
      input: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description: 'what to see: "app" (the default), "backdrop", or an open panel\'s id',
          },
        },
      },
      agent: true,
      palette: false,
      enabled: () => this.policy !== "never",
      run: async (args) => {
        const target = String(args.target ?? "app");
        const what = this.describe(target); // an unknown target fails before anyone is asked
        await this.consent(what);
        const shot = await this.capture(target);
        const how =
          shot.how === "tab"
            ? "from the shared tab"
            : shot.how === "own"
              ? "as it draws itself"
              : "drawn from the page";
        return {
          type: "image",
          data: shot.data,
          mimeType: shot.mimeType,
          text: `A picture of ${what}, ${shot.width}×${shot.height}, ${how}.${shot.note ? ` Note: ${shot.note}.` : ""}`,
        };
      },
    });
  }

  /** the user's leave for the agent to see this, per their setting: throws when refused */
  private async consent(what: string) {
    if (this.policy === "allow") return;
    if (this.policy === "never")
      throw new Error("The user has turned off screenshots for the agent.");
    const who = this.shell.agents.active?.name ?? "The agent";
    const share = this.canShare && !this.sharing;
    const answer = await this.shell.questions.ask({
      text: `${who} wants to see ${what}.`,
      options: [
        { id: "once", label: "Allow", kind: "allow" },
        ...(share
          ? [{ id: "share", label: "Allow, and share the tab", kind: "allow" as const }]
          : []),
        { id: "always", label: "Always allow", kind: "allow" },
        { id: "no", label: "Don't allow", kind: "reject" },
      ],
    });
    if (answer === "always") this.setPolicy("allow");
    if (answer === "share")
      // still within the click that answered: the browser lets a page ask to share only then
      await this.shareTab().catch(() => undefined);
    if (!answer || answer === "no") throw new Error("The user didn't let you see the screen.");
  }

  /** A picture of the backdrop for screenshots, from whatever draws it (a 3D stage renders its
   *  frame); without one, the backdrop is drawn from its DOM. */
  setBackdrop(fn: () => Promise<CaptureSource>): Unsubscribe {
    this.backdrop = fn;
    return () => {
      if (this.backdrop === fn) this.backdrop = null;
    };
  }

  get policy(): ScreenPolicy {
    return this.store.get<ScreenPolicy>("policy", "ask");
  }
  setPolicy(p: ScreenPolicy) {
    this.store.set("policy", p);
    this.events.emit("policy", undefined);
  }

  /** the browser can share a tab */
  get canShare(): boolean {
    return typeof navigator.mediaDevices?.getDisplayMedia === "function";
  }
  get sharing(): boolean {
    return (
      !!this.stream?.getVideoTracks()[0] && this.stream.getVideoTracks()[0]!.readyState === "live"
    );
  }

  /** Share this tab for screenshots. Call it from a click: the browser asks the user, and shows
   *  that the tab is shared until it is stopped (here, or from the browser's own bar). */
  async shareTab(): Promise<void> {
    if (this.sharing) return;
    if (!this.canShare) throw new Error("this browser can't share a tab");
    const dpr = devicePixelRatio || 1;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        displaySurface: "browser",
        width: { ideal: Math.round(innerWidth * dpr) },
        height: { ideal: Math.round(innerHeight * dpr) },
      },
      audio: false,
      // Chrome: offer this tab first, and don't hide it from the list
      preferCurrentTab: true,
      selfBrowserSurface: "include",
    } as DisplayMediaStreamOptions);
    const track = stream.getVideoTracks()[0]!;
    if (track.getSettings().displaySurface && track.getSettings().displaySurface !== "browser") {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("that wasn't a tab: share this tab, so its panels can be cropped from it");
    }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    track.addEventListener("ended", () => this.stopSharing());
    this.stream = stream;
    this.video = video;
    this.events.emit("sharing", undefined);
  }

  stopSharing() {
    if (!this.stream) return;
    this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.video) this.video.srcObject = null;
    this.video = null;
    this.events.emit("sharing", undefined);
  }

  /** what a target names: "app" (everything), "backdrop", or an open panel's id */
  describe(target: string): string {
    if (target === "app") return "the whole app";
    if (target === "backdrop") return "the background";
    const p = this.panel(target);
    return `the ${p.title} panel`;
  }

  /** a picture of the target, scaled down to fit 1280 pixels */
  async capture(target: string): Promise<Shot> {
    let shot: Shot;
    const root = this.shell.root;
    if (target === "app") shot = await this.take(null, root.getBoundingClientRect(), root);
    // the backdrop alone when drawn from the page; what shows of it when seen through the tab
    else if (target === "backdrop")
      shot = await this.take(this.backdrop, this.freeArea(), this.shell.backdrop);
    else {
      const p = this.panel(target);
      const own = p.type.capture ? () => p.type.capture!(p) : null;
      const box = p.dv.group.element;
      const frame = box.closest<HTMLElement>(".dv-resize-container") ?? box;
      shot = await this.take(own, frame.getBoundingClientRect(), root);
      this.flash(frame);
    }
    return shot;
  }

  // ---------------------------------------------------------------- inside

  private panel(target: string): Panel {
    const ps = this.shell.panels;
    const p =
      ps.get(target) ??
      (() => {
        const all = ps.list().filter((x) => x.type.id === target);
        return all.length === 1 ? all[0] : undefined;
      })();
    if (!p)
      throw new Error(
        `no open panel "${target}": the targets are "app", "backdrop", and the open panels: ${ps
          .list()
          .map((x) => `"${x.key}"`)
          .join(", ")}`,
      );
    if (p.dv.group.activePanel?.id !== p.key)
      throw new Error(
        `the ${p.title} panel is a tab behind another one: bring it to the front first (panels.focus)`,
      );
    return p;
  }

  /** the free area, for a backdrop seen through the tab: what isn't under a docked panel */
  private freeArea(): DOMRect {
    const a = this.shell.panels.area(),
      root = this.shell.root.getBoundingClientRect();
    return new DOMRect(a.x + root.left, a.y + root.top, a.w, a.h);
  }

  /** Its own picture; else the tab's pixels in `rect`; else `draw` drawn again from the DOM, and
   *  cropped to `rect` when that is the whole app (a panel's content isn't inside its element:
   *  Dockview lays it over it). */
  private async take(
    own: (() => Promise<CaptureSource>) | null,
    rect: DOMRect,
    draw: HTMLElement,
  ): Promise<Shot> {
    if (own) return this.encode(await own(), "own");
    if (this.sharing) {
      const frame = await this.tabFrame(rect);
      if (frame) return this.encode(frame, "tab");
    }
    const { domToCanvas } = await import("modern-screenshot");
    const scale = Math.min(devicePixelRatio || 1, 2);
    const drawn = await domToCanvas(draw, {
      scale,
      features: { restoreScrollPosition: true }, // a scrolled log as the user has it
      backgroundColor: getComputedStyle(this.shell.root).getPropertyValue("--zt-bg").trim() || null,
    });
    let canvas = drawn;
    if (draw === this.shell.root) {
      const o = draw.getBoundingClientRect();
      const x = Math.max(0, rect.left - o.left),
        y = Math.max(0, rect.top - o.top);
      const w = Math.min(o.width - x, rect.width),
        h = Math.min(o.height - y, rect.height);
      if (w <= 0 || h <= 0) throw new Error("it isn't on the screen");
      canvas = document.createElement("canvas");
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      canvas
        .getContext("2d")!
        .drawImage(
          drawn,
          x * scale,
          y * scale,
          w * scale,
          h * scale,
          0,
          0,
          canvas.width,
          canvas.height,
        );
    }
    // frames of another origin (apps, widgets) can't be drawn: say so when one is in the picture
    const framed = [...draw.querySelectorAll("iframe")].some((f) => {
      const r = f.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.right > rect.left &&
        r.left < rect.right &&
        r.bottom > rect.top &&
        r.top < rect.bottom
      );
    });
    return this.encode(
      canvas,
      "page",
      framed
        ? "apps and widgets in it show blank (they run in frames of their own); if the user shares the tab, they show"
        : undefined,
    );
  }

  /** the tab's current pixels in this rectangle (CSS pixels of the viewport), or null when what
   *  is shared doesn't look like this tab */
  private async tabFrame(r: DOMRect): Promise<HTMLCanvasElement | null> {
    const video = this.video!;
    // a frame from after the request, when the tab is changing (a still tab sends none)
    const v = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (v.requestVideoFrameCallback)
      await Promise.race([
        new Promise<void>((resolve) => v.requestVideoFrameCallback!(() => resolve())),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
    const vw = video.videoWidth,
      vh = video.videoHeight;
    if (!vw || !vh) return null;
    if (Math.abs(vw / vh - innerWidth / innerHeight) > 0.03) return null; // another tab, or resized
    const sx = vw / innerWidth,
      sy = vh / innerHeight;
    const x = Math.max(0, r.left),
      y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x,
      h = Math.min(innerHeight, r.bottom) - y;
    if (w <= 0 || h <= 0) return null;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * sx);
    canvas.height = Math.round(h * sy);
    canvas
      .getContext("2d")!
      .drawImage(video, x * sx, y * sy, w * sx, h * sy, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  /** scaled to fit MAX, as JPEG */
  private async encode(source: CaptureSource, how: Shot["how"], note?: string): Promise<Shot> {
    const img = source instanceof Blob ? await createImageBitmap(source) : source;
    const sw = width(img),
      sh = height(img);
    if (!sw || !sh) throw new Error("there was nothing to see (it has no size)");
    const k = Math.min(1, MAX / Math.max(sw, sh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sw * k));
    canvas.height = Math.max(1, Math.round(sh * k));
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff"; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", QUALITY),
    );
    if (!blob) throw new Error("the picture couldn't be made");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return {
      data: btoa(bin),
      mimeType: "image/jpeg",
      width: canvas.width,
      height: canvas.height,
      how,
      ...(note ? { note } : {}),
    };
  }

  /** the panel that was captured flashes, after the picture */
  private flash(el: HTMLElement) {
    el.classList.remove("zt-captured");
    void el.offsetWidth;
    el.classList.add("zt-captured");
    setTimeout(() => el.classList.remove("zt-captured"), 900);
  }
}

function width(s: CanvasImageSource): number {
  if (s instanceof HTMLVideoElement) return s.videoWidth;
  if (s instanceof HTMLImageElement) return s.naturalWidth;
  if (typeof VideoFrame !== "undefined" && s instanceof VideoFrame) return s.displayWidth;
  return (s as { width: number }).width;
}
function height(s: CanvasImageSource): number {
  if (s instanceof HTMLVideoElement) return s.videoHeight;
  if (s instanceof HTMLImageElement) return s.naturalHeight;
  if (typeof VideoFrame !== "undefined" && s instanceof VideoFrame) return s.displayHeight;
  return (s as { height: number }).height;
}
