import http from "node:http";
import { buildCsp } from "../src/apps/sandbox";

// The app sandbox: the proxy page MCP Apps are loaded through, served on an origin of its own
// (this listener, on another port than the app's page) so an app's HTML never runs at the app's
// origin. Each request's Content-Security-Policy header is built from the `csp` query parameter:
// what the app's resource declared, and nothing more (no declaration: no network).
//
//   host page ── postMessage ── /sandbox (this page) ── inner frame: the app's HTML
//
// The proxy answers only the page that embeds it, which must be one of `hostOrigins`; it writes
// the HTML it is handed into its inner frame and relays messages both ways. Nothing else is
// served here, and nothing here knows a secret.
// (Agents with their own sandbox, such as an OpenClaw gateway, don't use this one.)

export interface SandboxOptions {
  port: number;
  host?: string;
  /** the origins allowed to embed the proxy (the app's pages) */
  hostOrigins: string[];
}

export function sandboxPage(hostOrigins: string[]): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>App sandbox</title>
<style>html,body{margin:0;height:100%;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><script>
(() => {
  const ALLOWED = ${JSON.stringify(hostOrigins)};
  if (window.self === window.top) throw new Error("the sandbox only runs in a frame");
  let host;
  try { host = new URL(document.referrer).origin; } catch { throw new Error("the sandbox can't tell who embeds it"); }
  if (!ALLOWED.includes(host)) throw new Error("the sandbox isn't for " + host);
  // the embedding page must be out of reach: reading it has to fail
  try { void window.top.document; throw 0; } catch (e) { if (e === 0) throw new Error("the sandbox isn't isolated from its host"); }
  const inner = document.createElement("iframe");
  inner.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
  document.body.appendChild(inner);
  const ALLOW = { camera: "camera", microphone: "microphone", geolocation: "geolocation", clipboardWrite: "clipboard-write" };
  window.addEventListener("message", (event) => {
    if (event.source === window.parent) {
      if (event.origin !== host) return;
      const data = event.data;
      if (data && data.method === "ui/notifications/sandbox-resource-ready") {
        const params = data.params || {};
        const allow = Object.keys(ALLOW).filter((k) => params.permissions && params.permissions[k]).map((k) => ALLOW[k]).join("; ");
        if (allow) inner.setAttribute("allow", allow);
        if (typeof params.html === "string") {
          const doc = inner.contentDocument;
          if (doc) { doc.open(); doc.write(params.html); doc.close(); } else inner.srcdoc = params.html;
        }
      } else if (inner.contentWindow) inner.contentWindow.postMessage(data, "*");
    } else if (event.source === inner.contentWindow) {
      if (event.origin !== location.origin) return;
      window.parent.postMessage(event.data, host);
    }
  });
  window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, host);
})();
</script></body></html>`;
}

export function startSandbox(opts: SandboxOptions): http.Server {
  const page = sandboxPage(opts.hostOrigins);
  const server = http.createServer((req, res) => {
    // (compared before it is parsed: a malformed address would throw, and end the server)
    if (req.method !== "GET" || (req.url ?? "/").split("?")[0] !== "/sandbox") {
      res.writeHead(404).end("Only the app sandbox is served here.");
      return;
    }
    const url = new URL(req.url!, "http://sandbox");
    let csp: unknown;
    try {
      csp = url.searchParams.has("csp") ? JSON.parse(url.searchParams.get("csp")!) : undefined;
    } catch {
      csp = undefined;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `${buildCsp(csp && typeof csp === "object" ? csp : undefined)}; frame-ancestors ${opts.hostOrigins.join(" ")}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(page);
  });
  server.listen(opts.port, opts.host ?? "127.0.0.1");
  return server;
}
