import type { Plugin } from "../core/shell";
import { AppView } from "../apps/view";
import { defaultSandboxOrigin, sandboxUrlFor } from "../apps/sandbox";
import type { McpAppBackend } from "../apps/types";
import { PLACES, type Place } from "../panels/types";
import { h } from "../core/dom";

// Widgets: small pages the agent writes and shows on the desk (a forecast, a table, a chart, a
// checklist), each in a window of its own.
//
//   widgets.show {html, title?, id?, place?, width?, height?}   show one; the same id replaces it
//   widgets.close {id}
//
// A widget runs as an MCP App does: in the app sandbox, on an origin of its own, with no network,
// so what it shows has to be in its HTML; except that the user may allow sources (Settings →
// Widgets: a CDN, say) that widgets load scripts, styles, images, fonts and media from. Fetching
// data stays shut either way. It is wrapped in a page that speaks the MCP Apps
// handshake for it and gives it the app's look: the theme's colours and fonts as the spec's CSS
// variables (they follow when the theme changes), and plain styles for text, tables and buttons.
// A script in it can send the agent a message as the user: zataku.send("…").
// Widgets are kept in the browser's storage and come back where they were after a reload; closing
// one forgets it.

export const WIDGET_PANEL = "widget";
const KEY = "widget:";

export interface WidgetsOptions {
  /** the sandbox's origin (default: the dev server's, on the next port) */
  sandboxOrigin?: string;
  /** the biggest widget, in characters of HTML (default 512 000) */
  maxSize?: number;
}

interface Widget {
  id: string;
  title: string;
  html: string;
}

export function widgets(opts: WidgetsOptions = {}): Plugin {
  const maxSize = opts.maxSize ?? 512_000;
  return {
    id: "widgets",
    setup(shell) {
      const store = shell.storeFor("widgets");
      const all = () => store.get<Record<string, Widget>>("all", {});
      const get = (id: string): Widget | undefined => all()[id];
      const put = (w: Widget) => store.set("all", { ...all(), [w.id]: w });
      const forget = (id: string) => {
        const rest = all();
        delete rest[id];
        store.set("all", rest);
      };
      const views = new Map<string, AppView>();
      /** where widgets may load scripts and such from: the user's list */
      const sources = () => store.get<string[]>("sources", []);

      const backend = (id: string): McpAppBackend => ({
        load: async () => {
          const w = get(id);
          if (!w) throw new Error("this widget is gone");
          const origin = opts.sandboxOrigin ?? defaultSandboxOrigin();
          if (!origin) throw new Error("no app sandbox is set up (widgets({ sandboxOrigin }))");
          const allowed = sources();
          const csp = allowed.length ? { resourceDomains: allowed } : undefined;
          return {
            sandboxUrl: sandboxUrlFor(origin, csp, location.origin),
            html: wrap(w.html),
            ...(csp ? { csp } : {}),
            toolInput: {},
          };
        },
        callTool: async () => {
          throw new Error("a widget has no tools");
        },
      });

      const offs = [
        shell.panels.register({
          id: WIDGET_PANEL,
          title: "Widget",
          icon: "▦",
          size: { w: 360, h: 300 },
          place: "float",
          restores: true,
          mount: ({ panel, body }) => {
            const id = panel.key.slice(KEY.length);
            const w = get(id);
            if (!w) {
              setTimeout(() => panel.close(), 0); // from a saved layout, and no longer kept
              return;
            }
            body.classList.add("zt-app-panel");
            const view = new AppView(backend(id), {
              title: w.title,
              host: shell.info,
              styles: () => shell.themes.appStyles(),
              display: "pip",
              availableDisplayModes: ["pip"],
              onMessage: (text) => shell.agents.active?.send(text),
            });
            views.set(id, view);
            body.append(view.el);
            void view.start();
            const offTheme = shell.themes.events.on("change", () => view.refresh());
            let leaving = false;
            const offUnload = () => (leaving = true);
            addEventListener("pagehide", offUnload);
            return () => {
              offTheme();
              removeEventListener("pagehide", offUnload);
              views.delete(id);
              void view.destroy();
              if (!leaving) forget(id); // closed: it doesn't come back
            };
          },
        }),
        shell.commands.register(
          {
            id: "widgets.show",
            title: "Show a widget",
            description: () => {
              const open = shell.panels
                .list()
                .filter((p) => p.type.id === WIDGET_PANEL)
                .map((p) => `"${p.key.slice(KEY.length)}" (${p.title})`);
              return (
                "Show the user a small page you write, in a window of its own on their screen: a forecast, a table, a chart, a checklist. " +
                "Give its HTML: what goes in the body, or a whole document. Inline styles and scripts work. It can't fetch anything: put the data in the HTML. " +
                (sources().length
                  ? `It may load scripts, styles, images, fonts and media (<script src>, <link>, <img>) from these sources the user allows, and nowhere else: ${sources().join(", ")}. Load a library from there rather than pasting it in. `
                  : "It can't load anything from the network either (no <script src> from a CDN): the user can allow sources in Settings → Widgets. ") +
                "Don't paste large encoded data (base64, a minified library) into the HTML: copying a long string by hand goes wrong, and one wrong character breaks it. " +
                "It starts with the app's look (font, colours, plain tables and buttons), and these CSS variables follow the user's theme: --color-background-primary, --color-background-secondary, --color-text-primary, --color-text-secondary, --color-text-info (the accent colour), --color-border-primary, --font-sans, --font-mono, --border-radius-md. " +
                'A script in it can send you a message as the user: zataku.send("…"). ' +
                "Give an id to change it later: showing one with the id of one that is open replaces its content in place. Move or resize it with the panels commands (its panel id is widget:<id>). " +
                (open.length ? `Showing now: ${open.join(", ")}.` : "None is showing now.")
              );
            },
            input: {
              type: "object",
              properties: {
                html: { type: "string", description: "the widget's HTML" },
                title: { type: "string", description: "its window's title" },
                id: {
                  type: "string",
                  description:
                    "a short name for it (letters, digits, dashes), to replace or close it later; default: from the title",
                },
                place: {
                  type: "string",
                  enum: [...PLACES],
                  description: "where it goes the first time (default: floating)",
                },
                width: { type: "number", description: "its width in pixels" },
                height: { type: "number", description: "its height in pixels" },
              },
              required: ["html"],
            },
            agent: true,
            run: (args) => {
              const html = String(args.html ?? "");
              if (!html.trim()) throw new Error("the widget needs some HTML");
              if (html.length > maxSize)
                throw new Error(`that widget is too big (over ${maxSize} characters of HTML)`);
              const title = oneLine(String(args.title ?? "")) || "Widget";
              const id =
                slug(String(args.id ?? "")) || slug(title) || `w${Date.now().toString(36)}`;
              const place = PLACES.includes(args.place as Place)
                ? (args.place as Place)
                : undefined;
              const key = KEY + id;
              const was = shell.panels.get(key);
              put({ id, title, html });
              if (was) {
                was.setTitle(title);
                if (place) was.place(place);
                was.focus();
                void views.get(id)?.start(); // the new HTML, in the same window
              } else shell.panels.open(WIDGET_PANEL, { key, title, place: place ?? "float" });
              const width = Number(args.width) || undefined,
                height = Number(args.height) || undefined;
              const panel = shell.panels.get(key)!;
              if (width || height) shell.panels.resize(panel, { width, height });
              return `The widget "${title}" is ${was ? "updated" : "showing"} (id "${id}", panel "${key}").`;
            },
          },
          {
            id: "widgets.sources",
            title: "Where widgets may load from",
            description:
              "The sources the user allows widgets to load scripts, styles, images, fonts and media from (they change them in Settings → Widgets).",
            agent: true,
            palette: false,
            run: () =>
              sources().length
                ? `Widgets may load from: ${sources().join(", ")}.`
                : "Widgets may load nothing from the network: the user hasn't allowed any source.",
          },
          {
            id: "widgets.close",
            title: "Close a widget",
            description: "Take a widget off the user's screen; it is forgotten.",
            input: {
              type: "object",
              properties: { id: { type: "string", description: "the widget's id" } },
              required: ["id"],
            },
            agent: true,
            run: (args) => {
              const id = String(args.id).replace(/^widget:/, "");
              const panel = shell.panels.get(KEY + id);
              if (!panel) throw new Error(`no widget "${id}" is showing`);
              const title = panel.title;
              panel.close();
              return `The widget "${title}" is closed.`;
            },
          },
        ),
        shell.settings.add({
          id: "widgets",
          title: "Widgets",
          mount: (el) => {
            const list = h("textarea", {
              rows: "3",
              spellcheck: "false",
              placeholder: "https://cdn.jsdelivr.net\nhttps://unpkg.com",
              "aria-label": "Where widgets may load from, one per line",
            });
            list.value = sources().join("\n");
            const error = h("p.zt-error", { hidden: true });
            const saved = h("span.zt-hint", { hidden: true }, "Saved.");
            const form = h(
              "form.zt-form",
              {},
              h("label", {}, "Widgets may load from (one per line)", list),
              h("div.zt-row", {}, h("button", { type: "submit" }, "Save"), saved),
              error,
              h(
                "p.zt-hint",
                {},
                "Scripts, styles, images, fonts and media, from these origins only (like https://cdn.jsdelivr.net). Widgets still can't fetch data. Empty: nothing from the network.",
              ),
            );
            form.addEventListener("submit", (e) => {
              e.preventDefault();
              const lines = list.value
                .split("\n")
                .map((l) => l.trim())
                .filter(Boolean);
              const bad: string[] = [],
                good: string[] = [];
              for (const l of lines) {
                const o = widgetSource(l);
                if (o) {
                  if (!good.includes(o)) good.push(o);
                } else bad.push(l);
              }
              error.hidden = !bad.length;
              error.textContent = bad.length
                ? `Not an origin a widget can load from: ${bad.join(", ")} (https://name, or http:// for this machine)`
                : "";
              if (bad.length) return;
              store.set("sources", good);
              list.value = good.join("\n");
              saved.hidden = false;
              setTimeout(() => (saved.hidden = true), 1500);
              for (const view of views.values()) void view.start(); // the widgets showing, again
            });
            el.append(form);
          },
        }),
      ];
      return () => offs.forEach((off) => off());
    },
  };
}

/** A source widgets may load from, as an origin: https, or http on this machine; nothing but the
 *  origin (no path, no query). null when it isn't one. */
export function widgetSource(text: string): string | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== ""))
    return null;
  return u.origin;
}

function slug(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function oneLine(s: string) {
  return s.replace(/\s+/g, " ").trim().slice(0, 80);
}

// What every widget gets before its own HTML: the app's look, and the MCP Apps handshake.
const BASE_STYLE = `<style>
:root{color-scheme:light dark}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{padding:14px 16px;font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;line-height:1.45;color:var(--color-text-primary,CanvasText);background:var(--color-background-primary,Canvas)}
h1,h2,h3,h4{margin:0 0 .5em;line-height:1.2}
h1{font-size:1.5em}h2{font-size:1.25em}h3{font-size:1.05em}
p{margin:0 0 .6em}
small,.dim{color:var(--color-text-secondary,GrayText)}
a{color:var(--color-text-info,LinkText)}
code,pre{font-family:var(--font-mono,ui-monospace,monospace)}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--color-border-primary,#8884)}
button,input,select,textarea{font:inherit;color:inherit}
button{padding:5px 12px;border-radius:var(--border-radius-md,8px);border:1px solid var(--color-border-primary,#8886);background:var(--color-background-secondary,ButtonFace);cursor:pointer}
</style>`;

const BRIDGE = `<script>
(() => {
  let next = 0;
  const pending = new Map();
  const post = (m) => parent.postMessage(Object.assign({ jsonrpc: "2.0" }, m), "*");
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      post({ id, method, params });
    });
  const apply = (ctx) => {
    if (!ctx) return;
    const root = document.documentElement;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) for (const k in vars) if (vars[k] != null) root.style.setProperty(k, vars[k]);
    if (ctx.theme) root.style.colorScheme = ctx.theme;
  };
  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && !m.method) {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result); }
      return;
    }
    if (m.method === "ui/notifications/host-context-changed") apply(m.params);
    else if (m.method === "ui/resource-teardown") post({ id: m.id, result: {} });
    else if (m.id !== undefined) post({ id: m.id, error: { code: -32601, message: "a widget doesn't do " + m.method } });
  });
  window.zataku = {
    send: (text) => request("ui/message", { role: "user", content: [{ type: "text", text: String(text) }] }),
  };
  request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "zataku-widget", version: "1.0.0" }, appCapabilities: {} })
    .then((r) => { apply(r && r.hostContext); post({ method: "ui/notifications/initialized", params: {} }); });
})();
</script>`;

/** the agent's HTML, as a whole page with the look and the handshake first */
export function wrap(html: string): string {
  const head = BASE_STYLE + BRIDGE;
  if (/<head[\s>]/i.test(html)) return html.replace(/<head(\s[^>]*)?>/i, (m) => m + head);
  if (/<html[\s>]/i.test(html))
    return html.replace(/<html(\s[^>]*)?>/i, (m) => `${m}<head>${head}</head>`);
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${html}</body></html>`;
}
