import type { McpAppBackend, AppResource, ToolResult } from "../../src/apps/types";
import type { GatewayClient } from "./gateway";

// MCP App views through the gateway (OpenClaw with `mcp.apps.enabled`). The gateway holds the MCP
// client; a view is named by the session and the view id its tool result carried, and everything
// the app asks for goes through the gateway to the app's own server:
//   -> mcp.app.view {sessionKey, viewId}
//        <- {html, csp?, permissions?, toolInput, toolResult, sandboxUrl, sandboxPort, sandboxOrigin?}
//   -> mcp.app.callTool {sessionKey, viewId, toolName, arguments}
//   -> mcp.app.listTools | listResources | listResourceTemplates {sessionKey, viewId, cursor?}
//   -> mcp.app.readResource {sessionKey, viewId, uri}
//   -> mcp.app.updateModelContext {sessionKey, viewId, content?, structuredContent?}   (newer gateways)
// The gateway serves the sandbox proxy itself, on a listener of its own (its port plus one unless
// `mcp.apps.sandboxOrigin` names another origin).

export function openclawAppBackend(
  gw: GatewayClient,
  sessionKey: string,
  viewId: string,
): McpAppBackend {
  const request = <T>(method: string, params: Record<string, unknown> = {}) =>
    gw.request<T>(method, { sessionKey, viewId, ...params });
  const paged = (cursor?: string) => (cursor ? { cursor } : {});
  return {
    async load(): Promise<AppResource> {
      const v = await request<Record<string, any>>("mcp.app.view");
      if (typeof v?.html !== "string") throw new Error("the gateway returned no app");
      return {
        sandboxUrl: resolveSandboxUrl(
          String(v.sandboxUrl ?? ""),
          Number(v.sandboxPort),
          typeof v.sandboxOrigin === "string" ? v.sandboxOrigin : undefined,
          gw.gatewayUrl,
        ),
        html: v.html,
        ...(v.csp ? { csp: v.csp } : {}),
        ...(v.permissions ? { permissions: v.permissions } : {}),
        toolInput:
          v.toolInput && typeof v.toolInput === "object" && !Array.isArray(v.toolInput)
            ? v.toolInput
            : {},
        ...(v.toolResult ? { toolResult: v.toolResult as ToolResult } : {}),
      };
    },
    callTool: (name, args) =>
      request<ToolResult>("mcp.app.callTool", { toolName: name, arguments: args }),
    listTools: (cursor) => request("mcp.app.listTools", paged(cursor)),
    listResources: (cursor) => request("mcp.app.listResources", paged(cursor)),
    listResourceTemplates: (cursor) => request("mcp.app.listResourceTemplates", paged(cursor)),
    readResource: (uri) => request("mcp.app.readResource", { uri }),
    updateModelContext: async (params) => {
      await request("mcp.app.updateModelContext", params);
    },
  };
}

/** The sandbox proxy's URL from what mcp.app.view named, checked as the Control UI checks it: on
 *  the configured sandbox origin (or the gateway's host at the sandbox port), never the page's
 *  own origin or the gateway's, and only the proxy's path. */
export function resolveSandboxUrl(
  value: string,
  sandboxPort: number,
  sandboxOrigin: string | undefined,
  gatewayUrl: string,
  hostOrigin = location.origin,
): string {
  const bad = () => new Error("the gateway named an invalid app sandbox");
  if (!Number.isInteger(sandboxPort) || sandboxPort < 1 || sandboxPort > 65535) throw bad();
  const gateway = new URL(gatewayUrl || hostOrigin, hostOrigin);
  if (gateway.protocol === "ws:") gateway.protocol = "http:";
  else if (gateway.protocol === "wss:") gateway.protocol = "https:";
  if (gateway.protocol !== "http:" && gateway.protocol !== "https:") throw bad();
  let base: URL;
  if (sandboxOrigin) {
    base = new URL(sandboxOrigin);
    if (base.origin !== sandboxOrigin.replace(/\/$/, "") || base.username || base.password)
      throw bad();
  } else {
    base = new URL(gateway.origin);
    base.port = String(sandboxPort);
  }
  base.pathname = "/";
  base.search = "";
  base.hash = "";
  const resolved = new URL(value, base);
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    base.origin === new URL(hostOrigin).origin ||
    base.origin === gateway.origin ||
    resolved.origin !== base.origin ||
    resolved.pathname !== "/mcp-app-sandbox"
  )
    throw bad();
  return resolved.href;
}
