import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import {
  RESOURCE_MIME_TYPE,
  getToolUiResourceUri,
  isToolVisibilityAppOnly,
  isToolVisibilityModelOnly,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { Emitter } from "../../src/core/emitter";
import { h, errorText } from "../../src/core/dom";
import type { Plugin } from "../../src/core/shell";
import type { Store } from "../../src/core/store";
import type {
  AgentConnection,
  AgentEvents,
  AppRef,
  ConnectionStatus,
  Message,
} from "../../src/agent/types";
import type { McpAppBackend, ToolResult } from "../../src/apps/types";
import { defaultSandboxOrigin, sandboxUrlFor } from "../../src/apps/sandbox";

// The MCP bench: an "agent" with no model behind it. It connects to MCP servers from the page
// (streamable HTTP) and you are the model: list their tools, call one, and a tool that has an app
// opens it, hosted exactly as an agent's would be. For building and checking MCP servers and
// their apps, and for working on this shell without an agent running.
//
//   /tools                 the servers' tools
//   /call <tool> {json}    call a tool (or just: <tool> {json})
//   /skills                the skills the servers offer (SEP-2640)
//
// Apps load through this app's own sandbox (server/sandbox.ts).

export interface McpBenchOptions {
  /** MCP server URLs when none were saved (streamable HTTP; relative to the page is fine) */
  servers?: string[];
  /** the sandbox proxy's origin (default: this host at the dev server's sandbox port) */
  sandboxOrigin?: string;
}

interface Tool {
  name: string;
  title?: string;
  description?: string;
  _meta?: Record<string, unknown>;
}
interface Server {
  url: string;
  name: string;
  client: Client;
  tools: Tool[];
  skills: SkillsClient;
}
interface View {
  server: Server;
  tool: Tool;
  input: Record<string, unknown>;
  result: ToolResult;
  resourceUri: string;
}

const UI_EXTENSION = "io.modelcontextprotocol/ui";

export function mcpBench(opts: McpBenchOptions = {}): Plugin {
  return {
    id: "mcp-bench",
    setup: (shell) =>
      shell.agents.register(new BenchAgent(opts, shell.storeFor("mcp-bench"), shell.info)),
  };
}

class BenchAgent implements AgentConnection {
  readonly id = "mcp-bench";
  readonly name = "MCP bench";
  status: ConnectionStatus = "disconnected";
  detail = "";
  messages: Message[] = [];
  private events = new Emitter<AgentEvents>();
  private servers: Server[] = [];
  private views = new Map<string, View>();
  private generation = 0;
  private serial = 0;

  constructor(
    private opts: McpBenchOptions,
    private store: Store,
    private info: { name: string; version: string },
  ) {}

  on<K extends keyof AgentEvents>(event: K, listener: (payload: AgentEvents[K]) => void) {
    return this.events.on(event, listener);
  }

  private get urls(): string[] {
    return this.store.get("servers", this.opts.servers ?? []);
  }

  connect() {
    void this.open();
  }

  disconnect() {
    this.generation++;
    for (const s of this.servers.splice(0)) void s.client.close().catch(() => undefined);
    this.setStatus("disconnected", "");
  }

  private async open() {
    const gen = ++this.generation;
    for (const s of this.servers.splice(0)) void s.client.close().catch(() => undefined);
    const urls = this.urls;
    if (!urls.length) {
      this.setStatus("attention", "Add an MCP server in Settings.");
      return;
    }
    this.setStatus("connecting", "Connecting…");
    const failed: string[] = [];
    for (const url of urls) {
      try {
        const client = new Client(
          { name: this.info.name, version: this.info.version },
          { capabilities: { extensions: { [UI_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } },
        );
        await client.connect(new StreamableHTTPClientTransport(new URL(url, location.href)));
        const tools: Tool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          tools.push(...(page.tools as Tool[]));
          cursor = page.nextCursor;
        } while (cursor);
        if (gen !== this.generation) {
          void client.close().catch(() => undefined);
          return;
        }
        this.servers.push({
          url,
          name: client.getServerVersion()?.name ?? url,
          client,
          tools,
          skills: new SkillsClient(client),
        });
      } catch (e) {
        failed.push(`${url}: ${errorText(e)}`);
      }
    }
    if (gen !== this.generation) return;
    if (!this.servers.length) this.setStatus("error", failed.join(" · "));
    else this.setStatus("connected", failed.join(" · "));
    if (this.servers.length && !this.messages.length) this.say(this.help());
  }

  private setStatus(status: ConnectionStatus, detail: string) {
    this.status = status;
    this.detail = detail;
    this.events.emit("status", undefined);
  }

  // ---------------------------------------------------------------- the conversation

  async send(text: string) {
    const line = text.trim();
    if (!line) return;
    this.push({ role: "user", text: line });
    try {
      if (line === "/tools" || line === "/help") this.say(this.help());
      else if (line === "/skills") this.say(await this.skills());
      else await this.call(line.replace(/^\/call\s+/, ""));
    } catch (e) {
      this.push({ role: "assistant", text: "", error: errorText(e) });
    }
  }

  async note(text: string) {
    this.push({ role: "user", text, note: true });
  }

  private push(m: Omit<Message, "id">) {
    this.messages.push({ id: `m${++this.serial}`, at: Date.now(), ...m });
    this.events.emit("messages", undefined);
  }

  private say(text: string) {
    this.push({ role: "assistant", text });
  }

  private help() {
    const lines = this.servers.flatMap((s) => [
      `**${s.name}**`,
      ...s.tools.map(
        (t) =>
          `- \`${t.name}\`${getToolUiResourceUri(t as never) ? " ▣" : ""}${isToolVisibilityAppOnly(t as never) ? " (its app only)" : ""}${t.description ? `: ${t.description}` : ""}`,
      ),
    ]);
    return [
      ...lines,
      "",
      "Call one with `<tool> {json arguments}`. ▣ opens an app. `/skills` lists skills.",
    ].join("\n");
  }

  private async skills() {
    const lines: string[] = [];
    for (const s of this.servers) {
      if (!s.skills.supported) {
        lines.push(`**${s.name}** offers no skills.`);
        continue;
      }
      const { skills } = await s.skills.list();
      lines.push(
        `**${s.name}**`,
        ...skills.map(
          (k) =>
            `- \`${k.uri}\`: ${String((k.frontmatter as Record<string, unknown>)?.description ?? "")}`,
        ),
      );
    }
    return lines.join("\n") || "No server is connected.";
  }

  private async call(line: string) {
    const match = /^(\S+)\s*([\s\S]*)$/.exec(line);
    const name = match?.[1] ?? "";
    const server = this.servers.find((s) => s.tools.some((t) => t.name === name));
    const tool = server?.tools.find((t) => t.name === name);
    if (!server || !tool) throw new Error(`No tool "${name}". /tools lists them.`);
    if (isToolVisibilityAppOnly(tool as never))
      throw new Error(`"${name}" is for its app only: a model never sees it.`);
    let input: Record<string, unknown> = {};
    if (match?.[2]?.trim()) {
      try {
        input = JSON.parse(match[2]);
      } catch {
        throw new Error('The arguments must be JSON, like {"start": 3}.');
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("The arguments must be a JSON object.");
    }
    const result = (await server.client.callTool({ name, arguments: input })) as ToolResult;
    const resourceUri = getToolUiResourceUri(tool as never);
    if (resourceUri && !result.isError) {
      const id = `view-${++this.serial}`;
      this.views.set(id, { server, tool, input, result, resourceUri });
      const app: AppRef = {
        id,
        title: tool.title ?? tool.name,
        server: server.name,
        tool: tool.name,
        resourceUri,
      };
      this.push({ role: "assistant", text: "", app });
    }
    const blocks = (result.content ?? []) as {
      type?: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    const images = blocks
      .filter((b) => b.type === "image" && b.data && b.mimeType?.startsWith("image/"))
      .map((b) => `data:${b.mimeType};base64,${b.data}`);
    const text = blocks
      .filter((b) => !(b.type === "image" && b.data))
      .map((b) => (b.type === "text" ? (b.text ?? "") : `[${b.type}]`))
      .join("\n");
    this.push({
      role: "assistant",
      text: text || (images.length ? "" : "(no text in the result)"),
      ...(images.length ? { images } : {}),
      ...(result.isError ? { error: "The tool reported an error." } : {}),
    });
  }

  // ---------------------------------------------------------------- apps

  appBackend(app: AppRef): McpAppBackend {
    const view = () => {
      const v = this.views.get(app.id);
      if (!v) throw new Error("this app's tool call is gone");
      return v;
    };
    return {
      load: async () => {
        const v = view();
        const res = await v.server.client.readResource({ uri: v.resourceUri });
        const content = (
          res.contents as {
            uri: string;
            mimeType?: string;
            text?: string;
            blob?: string;
            _meta?: { ui?: { csp?: any; permissions?: any } };
          }[]
        ).find((c) => c.mimeType === RESOURCE_MIME_TYPE);
        if (!content) throw new Error(`${v.resourceUri} isn't an MCP App (${RESOURCE_MIME_TYPE})`);
        const html =
          typeof content.text === "string"
            ? content.text
            : new TextDecoder().decode(
                Uint8Array.from(atob(content.blob ?? ""), (c) => c.charCodeAt(0)),
              );
        const csp = content._meta?.ui?.csp,
          permissions = content._meta?.ui?.permissions;
        const origin = this.opts.sandboxOrigin ?? defaultSandboxOrigin();
        if (!origin) throw new Error("no app sandbox is set up (mcpBench({ sandboxOrigin }))");
        return {
          sandboxUrl: sandboxUrlFor(origin, csp, location.origin),
          html,
          ...(csp ? { csp } : {}),
          ...(permissions ? { permissions } : {}),
          toolInput: v.input,
          toolResult: v.result,
        };
      },
      // an app reaches its own server's tools, and only the ones meant for apps
      callTool: async (name, args) => {
        const v = view(),
          tool = v.server.tools.find((t) => t.name === name);
        if (!tool || isToolVisibilityModelOnly(tool as never))
          throw new Error(`the app can't call "${name}"`);
        return (await v.server.client.callTool({ name, arguments: args ?? {} })) as ToolResult;
      },
      listTools: async () => ({
        tools: view().server.tools.filter((t) => !isToolVisibilityModelOnly(t as never)),
      }),
      listResources: async (cursor) =>
        (await view().server.client.listResources(cursor ? { cursor } : undefined)) as never,
      listResourceTemplates: async (cursor) =>
        (await view().server.client.listResourceTemplates(
          cursor ? { cursor } : undefined,
        )) as never,
      readResource: async (uri) => (await view().server.client.readResource({ uri })) as never,
      updateModelContext: async (params) => {
        const text =
          (params.content ?? [])
            .map((c) => c.text ?? "")
            .join("\n")
            .trim() || JSON.stringify(params.structuredContent ?? {});
        this.push({ role: "user", text: `${app.title}: ${text}`, note: true });
      },
    };
  }

  // ---------------------------------------------------------------- settings

  settings(el: HTMLElement) {
    const list = h("textarea", {
      rows: "3",
      spellcheck: "false",
      placeholder: "https://example.com/mcp",
      "aria-label": "MCP server URLs, one per line",
    });
    list.value = this.urls.join("\n");
    const form = h(
      "form.zt-form",
      {},
      h("label", {}, "MCP servers (one URL per line)", list),
      h("div.zt-row", {}, h("button.zt-primary", { type: "submit" }, "Connect")),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      this.store.set(
        "servers",
        list.value
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      this.connect();
    });
    el.append(form);
  }
}
