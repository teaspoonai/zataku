import type { McpUiResourceCsp } from "@modelcontextprotocol/ext-apps/app-bridge";

// The sandbox proxy's address and policy. An app's HTML never runs at the host page's origin: it
// is loaded through a proxy page on an origin of its own, whose Content-Security-Policy header is
// built from what the app's resource declared (nothing declared: no network at all).

/** a domain list safe to put in a CSP header: plain ASCII (a header holds nothing else; an
 *  international name is written in its xn-- form), no separators, quotes or whitespace */
export function cspSources(domains: unknown): string[] {
  return Array.isArray(domains)
    ? domains.filter(
        (d): d is string => typeof d === "string" && /^[!-~]+$/.test(d) && !/[;,'"]/.test(d),
      )
    : [];
}

/** the Content-Security-Policy for a sandbox page serving an app that declared `csp` */
export function buildCsp(csp: McpUiResourceCsp | undefined): string {
  const resource = cspSources(csp?.resourceDomains).join(" ");
  const connect = cspSources(csp?.connectDomains).join(" ");
  const frame = cspSources(csp?.frameDomains).join(" ");
  const base = cspSources(csp?.baseUriDomains).join(" ");
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resource}`.trim(),
    `style-src 'self' 'unsafe-inline' blob: data: ${resource}`.trim(),
    `img-src 'self' data: blob: ${resource}`.trim(),
    `font-src 'self' data: blob: ${resource}`.trim(),
    `media-src 'self' data: blob: ${resource}`.trim(),
    `connect-src ${connect || "'none'"}`,
    `worker-src 'self' blob: ${resource}`.trim(),
    `frame-src ${frame || "'none'"}`,
    "object-src 'none'",
    `base-uri ${base || "'none'"}`,
    "form-action 'none'",
  ].join("; ");
}

declare const __ZATAKU_SANDBOX_PORT__: number | undefined;

/** The app sandbox the server runs (server/sandbox.ts). The standalone server says where in the
 *  page it serves (<meta name="zataku-sandbox">: a port on this host, or an origin); the dev
 *  server gives its port at build time. "" when there is none. */
export function defaultSandboxOrigin(): string {
  const said = document.querySelector<HTMLMetaElement>('meta[name="zataku-sandbox"]')?.content;
  const at =
    said?.trim() ||
    (typeof __ZATAKU_SANDBOX_PORT__ === "number" ? String(__ZATAKU_SANDBOX_PORT__) : "");
  if (!at) return "";
  return /^\d+$/.test(at) ? `${location.protocol}//${location.hostname}:${at}` : new URL(at).origin;
}

/** the sandbox page's URL for an app, on `sandboxOrigin`; throws unless that origin is http(s)
 *  and differs from the host page's */
export function sandboxUrlFor(
  sandboxOrigin: string,
  csp: McpUiResourceCsp | undefined,
  hostOrigin: string,
): string {
  const base = new URL(sandboxOrigin);
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    base.origin === new URL(hostOrigin).origin
  ) {
    throw new Error("the app sandbox must be on another origin than the page");
  }
  const url = new URL("/sandbox", base.origin);
  if (csp) url.searchParams.set("csp", JSON.stringify(csp));
  return url.href;
}
