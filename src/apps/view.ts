import {
  AppBridge,
  PostMessageTransport,
  buildAllowAttribute,
  type McpUiDisplayMode,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { h, errorText } from "../core/dom";
import type { McpAppBackend } from "./types";

// One MCP App on the page (SEP-1865, the stable 2026-01-26 revision): a sandboxed frame and the
// bridge that speaks to it.
//
//   host page ── postMessage ── sandbox proxy (another origin) ── inner frame: the app's HTML
//
//   1. the backend gives the app's HTML, its declared CSP and permissions, the tool call that
//      opened it, and the sandbox proxy's URL;
//   2. the proxy loads and says ui/notifications/sandbox-proxy-ready; it gets the HTML
//      (sandbox-resource-ready) and writes it into its inner frame;
//   3. the app sends ui/initialize and is told who hosts it and how it is shown (host context);
//      after its `initialized` it gets the tool's input and result;
//   4. from then on the app may call its server's tools and read its resources (through the
//      backend), ask for a link to be opened, send a message to the conversation, tell the agent
//      something for its next turn, report its size, or ask for another display mode.
//
// The view doesn't decide where it is: the place that shows it (a chat log, a panel) does, and
// tells it with setDisplay(). Moving its element in the document reloads the frame in browsers
// without Element.moveBefore, so move it with moveTo(), which starts the app again when it must.

const READY_TIMEOUT_MS = 15_000;
const MIN_HEIGHT = 48,
  MAX_INLINE_HEIGHT = 1200;

export interface AppViewOptions {
  title: string;
  host: { name: string; version: string };
  /** the look to give the app: light or dark, and the host's colours as MCP Apps style variables */
  styles?: () => { theme: "dark" | "light"; variables: Record<string, string> };
  /** how it is shown now, and the modes this place can switch between */
  display: McpUiDisplayMode;
  availableDisplayModes: McpUiDisplayMode[];
  /** the app asks for another mode: do it (or not) and answer with the mode it is in afterwards */
  onRequestDisplayMode?: (mode: McpUiDisplayMode) => McpUiDisplayMode | Promise<McpUiDisplayMode>;
  /** the app sends a message into the conversation, as the user */
  onMessage?: (text: string) => void | Promise<void>;
  /** the app asks to open a link: return false to refuse. Default: http(s) links, in a new tab. */
  onOpenLink?: (url: string) => boolean;
  /** inline, the frame is as tall as the app says (within bounds); otherwise it fills its place */
  preferredHeight?: number | undefined;
}

export class AppView {
  readonly el: HTMLElement;
  private iframe: HTMLIFrameElement | null = null;
  private bridge: AppBridge | null = null;
  private transport: PostMessageTransport | null = null;
  private generation = 0;
  private height: number;
  private display: McpUiDisplayMode;
  private modes: McpUiDisplayMode[];
  private resize = new ResizeObserver(() => this.sendContext());
  state: "idle" | "loading" | "ready" | "error" = "idle";

  constructor(
    private backend: McpAppBackend,
    private opts: AppViewOptions,
  ) {
    this.el = h("div.zt-app");
    this.height = clampHeight(opts.preferredHeight ?? 320);
    this.display = opts.display;
    this.modes = opts.availableDisplayModes;
    this.resize.observe(this.el);
  }

  /** load the app (again): safe to call while a load is under way, the latest wins */
  async start(): Promise<void> {
    const gen = ++this.generation;
    await this.teardown();
    if (gen !== this.generation) return;
    this.state = "loading";
    this.el.replaceChildren(h("div.zt-app-status", {}, "Loading…"));
    try {
      const res = await this.backend.load();
      if (gen !== this.generation) return;
      const iframe = h("iframe", {
        title: this.opts.title,
        referrerpolicy: "origin",
        sandbox: "allow-scripts allow-same-origin allow-forms",
      });
      const allow = buildAllowAttribute(res.permissions);
      if (allow) iframe.setAttribute("allow", allow);
      this.iframe = iframe;
      this.el.replaceChildren(iframe);
      this.layout();

      // the proxy speaks first; only messages from this frame, at the sandbox's origin, count
      const sandboxOrigin = new URL(res.sandboxUrl).origin;
      if (sandboxOrigin === location.origin)
        throw new Error("the app sandbox must be on another origin than the page");
      const proxyReady = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          window.removeEventListener("message", onMessage);
          reject(new Error("the app sandbox didn't answer"));
        }, READY_TIMEOUT_MS);
        const onMessage = (e: MessageEvent) => {
          if (
            e.source !== iframe.contentWindow ||
            e.origin !== sandboxOrigin ||
            e.data?.method !== "ui/notifications/sandbox-proxy-ready"
          )
            return;
          window.clearTimeout(timer);
          window.removeEventListener("message", onMessage);
          resolve();
        };
        window.addEventListener("message", onMessage);
      });
      iframe.src = res.sandboxUrl;
      await proxyReady;
      if (gen !== this.generation || !iframe.contentWindow) return;

      const bridge = new AppBridge(
        null,
        this.opts.host,
        {
          openLinks: {},
          serverTools: {},
          ...(this.backend.readResource ? { serverResources: {} } : {}),
          ...(this.backend.updateModelContext
            ? { updateModelContext: { text: {}, structuredContent: {} } }
            : {}),
          ...(this.opts.onMessage ? { message: { text: {} } } : {}),
          sandbox: {
            csp: res.csp ?? {},
            ...(res.permissions ? { permissions: res.permissions } : {}),
          },
        },
        { hostContext: this.context() },
      );
      this.wire(bridge);
      const initialized = new Promise<void>((resolve) => {
        bridge.oninitialized = () => resolve();
      });
      const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow);
      this.bridge = bridge;
      this.transport = transport;
      await bridge.connect(transport);
      await bridge.sendSandboxResourceReady({
        html: res.html,
        ...(res.csp ? { csp: res.csp } : {}),
        ...(res.permissions ? { permissions: res.permissions } : {}),
      });
      await Promise.race([
        initialized,
        new Promise<never>((_, reject) =>
          window.setTimeout(() => reject(new Error("the app didn't start")), READY_TIMEOUT_MS),
        ),
      ]);
      if (gen !== this.generation) return;
      await bridge.sendToolInput({ arguments: res.toolInput });
      if (res.toolResult) await bridge.sendToolResult(res.toolResult as never);
      if (gen === this.generation) {
        this.state = "ready";
        this.sendContext(); // what changed on the host's side while the app was loading (its theme, its size)
      }
    } catch (e) {
      if (gen !== this.generation) return;
      await this.teardown();
      this.state = "error";
      this.el.replaceChildren(
        h(
          "div.zt-app-status.zt-error",
          {},
          `This app couldn't be shown: ${errorText(e)}`,
          h("button", { type: "button", onclick: () => void this.start() }, "Try again"),
        ),
      );
    }
  }

  /** the place showing it changed how it is shown */
  setDisplay(display: McpUiDisplayMode, available = this.modes) {
    this.display = display;
    this.modes = available;
    this.layout();
    this.sendContext();
  }

  /** put the view's element into `parent`, keeping the app running where the browser can */
  moveTo(parent: HTMLElement) {
    const move = (parent as { moveBefore?: (node: Node, before: Node | null) => void }).moveBefore;
    if (typeof move === "function" && this.el.isConnected && parent.isConnected) {
      try {
        move.call(parent, this.el, null);
        return;
      } catch {
        /* fall through: a plain move */
      }
    }
    const running = this.state === "ready" || this.state === "loading";
    parent.append(this.el);
    if (running) void this.start(); // the frame was reloaded by the move
  }

  async destroy() {
    this.generation++;
    this.resize.disconnect();
    await this.teardown();
    this.el.remove();
  }

  // ---------------------------------------------------------------- internals

  private wire(bridge: AppBridge) {
    const b = this.backend;
    bridge.oncalltool = async (p) => (await b.callTool(p.name, p.arguments)) as never;
    if (b.listResources)
      bridge.onlistresources = async (p) => (await b.listResources!(p?.cursor)) as never;
    if (b.listResourceTemplates)
      bridge.onlistresourcetemplates = async (p) =>
        (await b.listResourceTemplates!(p?.cursor)) as never;
    if (b.readResource)
      bridge.onreadresource = async (p) => (await b.readResource!(p.uri)) as never;
    if (b.updateModelContext)
      bridge.onupdatemodelcontext = async (p) => {
        await b.updateModelContext!(p as never);
        return {};
      };
    bridge.onopenlink = async ({ url }) =>
      (this.opts.onOpenLink ?? openLink)(url) ? {} : { isError: true };
    bridge.onmessage = async (p) => {
      const text = (p.content ?? [])
        .map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : ""))
        .join("\n")
        .trim();
      if (!text || !this.opts.onMessage) return { isError: true };
      await this.opts.onMessage(text);
      return {};
    };
    bridge.onrequestdisplaymode = async ({ mode }) => {
      const wanted =
        this.modes.includes(mode) && this.opts.onRequestDisplayMode
          ? await this.opts.onRequestDisplayMode(mode)
          : this.display;
      return { mode: wanted };
    };
    bridge.onsizechange = ({ height }) => {
      if (typeof height !== "number" || !Number.isFinite(height)) return;
      this.height = clampHeight(height);
      this.layout();
    };
  }

  private layout() {
    const inline = this.display === "inline";
    this.el.classList.toggle("zt-app-fill", !inline);
    if (this.iframe) this.iframe.style.height = inline ? `${this.height}px` : "100%";
  }

  private context(): McpUiHostContext {
    const inline = this.display === "inline";
    const width = Math.max(1, Math.round(this.el.clientWidth || 320));
    const touch = navigator.maxTouchPoints > 0;
    const look = this.opts.styles?.();
    return {
      theme:
        look?.theme ?? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"),
      ...(look
        ? {
            styles: {
              variables: look.variables as NonNullable<
                NonNullable<McpUiHostContext["styles"]>["variables"]
              >,
            },
          }
        : {}),
      displayMode: this.display,
      availableDisplayModes: this.modes,
      // inline the app chooses its height (up to a limit); elsewhere it gets the place's size
      containerDimensions: inline
        ? { width, maxHeight: MAX_INLINE_HEIGHT }
        : { width, height: Math.max(1, Math.round(this.el.clientHeight || 320)) },
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: "web",
      deviceCapabilities: { touch, hover: matchMedia("(hover: hover)").matches },
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    };
  }

  /** the host's side changed (its theme): tell the app */
  refresh() {
    this.sendContext();
  }

  private sendContext() {
    if (this.bridge && this.state === "ready") this.bridge.setHostContext(this.context());
  }

  private async teardown() {
    const { bridge, transport, iframe } = this;
    this.bridge = null;
    this.transport = null;
    this.iframe = null;
    this.state = "idle";
    if (bridge)
      await Promise.race([
        bridge.teardownResource({}).catch(() => undefined),
        new Promise((r) => setTimeout(r, 250)),
      ]);
    iframe?.remove();
    await transport?.close().catch(() => undefined);
  }
}

function clampHeight(px: number) {
  return Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_HEIGHT, Math.round(px)));
}

function openLink(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  window.open(u.href, "_blank", "noopener,noreferrer");
  return true;
}
