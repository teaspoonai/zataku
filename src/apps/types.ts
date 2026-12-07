import type {
  McpUiResourceCsp,
  McpUiResourcePermissions,
} from "@modelcontextprotocol/ext-apps/app-bridge";

// What an MCP App view (SEP-1865) needs from wherever its server is reached. The view itself
// (view.ts) is the same for every backend: an agent gateway that proxies the server, or an MCP
// client in the page.

/** loose shapes of MCP results: the bridge validates what crosses it */
export type ToolResult = {
  content?: unknown[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
};
export type ContentBlocks = { type: string; text?: string; [key: string]: unknown }[];

export interface AppResource {
  /** the sandbox proxy to load the app through: on another origin than this page (the spec's
   *  requirement), which the backend names because the backend runs it */
  sandboxUrl: string;
  /** the app: the ui:// resource's HTML */
  html: string;
  csp?: McpUiResourceCsp;
  permissions?: McpUiResourcePermissions;
  /** the arguments and result of the tool call that opened it */
  toolInput: Record<string, unknown>;
  toolResult?: ToolResult;
}

export interface McpAppBackend {
  load(): Promise<AppResource>;
  /** a tool of the app's own server, called by the app */
  callTool(name: string, args: Record<string, unknown> | undefined): Promise<ToolResult>;
  listTools?(cursor?: string): Promise<{ tools: unknown[]; nextCursor?: string }>;
  listResources?(cursor?: string): Promise<{ resources: unknown[]; nextCursor?: string }>;
  listResourceTemplates?(
    cursor?: string,
  ): Promise<{ resourceTemplates: unknown[]; nextCursor?: string }>;
  readResource?(uri: string): Promise<{ contents: unknown[] }>;
  /** what the app wants the agent to know for its next turn */
  updateModelContext?(params: {
    content?: ContentBlocks;
    structuredContent?: Record<string, unknown>;
  }): Promise<void>;
}
