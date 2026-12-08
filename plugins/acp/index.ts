import { methods } from "@agentclientprotocol/sdk";
import type {
  AgentCapabilities,
  AuthMethod,
  ClientConnection,
  ContentBlock,
  McpServer,
  PlanEntry,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { Emitter } from "../../src/core/emitter";
import { h, errorText } from "../../src/core/dom";
import type { Plugin, Shell } from "../../src/core/shell";
import type { Store } from "../../src/core/store";
import type {
  AgentConnection,
  AgentEvents,
  ConnectionStatus,
  Message,
  SessionInfo,
  Sessions,
  ToolActivity,
} from "../../src/agent/types";

// Agents that speak the Agent Client Protocol (https://agentclientprotocol.com): Claude Code (with
// its ACP adapter), Codex, Gemini CLI, goose, OpenClaw and others. The server starts them (the ACP
// relay, server/acp.ts, with the agents its config names); the page is the ACP client, over a
// WebSocket to the relay. Each agent set up there becomes one agent in the picker.
//
//   chat       a prompt turn: its reply, its thinking, its tool calls and its plan, as they stream
//   questions  the agent asking before it acts (session/request_permission), answered in the chat
//   sessions   when the agent can load one: the conversation comes back after a reload, and the
//              session picker lists them (from the agent, or the ones started here)
//   tools      the app's commands (agentCommands) handed to the agent as an MCP server, when it
//              takes MCP servers over HTTP
//   notes      context for its next turn, sent with the next prompt (ACP has no other way)
//
// The page offers no files and no terminal of its own: the agent uses its own, on the server.

export interface AcpOptions {
  /** where the relay is (default "/zataku/acp") */
  url?: string;
}

/** an agent the relay can start: what GET /zataku/acp lists */
export interface AcpAgentInfo {
  id: string;
  name: string;
  /** the folder its sessions work in unless the user picks another, on the server */
  cwd: string;
  /** the folders the user may pick from (and below); absent: any */
  folders?: string[];
  /** the home folder on the server, for a "~" the user types */
  home?: string;
  /** the app's commands as a stdio MCP server: this command, then the bridge's URL */
  mcpStdio?: { command: string; args: string[] };
}

export function acp(opts: AcpOptions = {}): Plugin {
  const base = (opts.url ?? "/zataku/acp").replace(/\/$/, "");
  return {
    id: "acp",
    async setup(shell) {
      let agents: AcpAgentInfo[] = [];
      try {
        const r = await fetch(base, { headers: { accept: "application/json" } });
        if (r.ok && r.headers.get("content-type")?.includes("json")) agents = await r.json();
      } catch {
        // no relay: no ACP agents
      }
      const offs = agents
        .filter((a) => a && typeof a.id === "string")
        .map((a) => shell.agents.register(new AcpAgent(a, base, shell)));
      return () => offs.forEach((off) => off());
    },
  };
}

interface ExitParams {
  code?: number | null;
  signal?: string | null;
  stderr?: string;
}
interface Remembered {
  id: string;
  /** the folder it works in */
  cwd?: string;
  title: string;
  updatedAt: number;
}

const TOOL_STATUS = {
  pending: "pending",
  in_progress: "running",
  completed: "done",
  failed: "failed",
} as const;
const PLAN_STATUS = { pending: "pending", in_progress: "running", completed: "done" } as const;
const STOPPED: Record<string, string> = {
  refusal: "It declined to go on.",
  max_tokens: "It ran out of room for its reply.",
  max_turn_requests: "It stopped after too many steps in one turn.",
};
const AUTH_REQUIRED = -32000;
const TEXT_MAX = 6000;
const KEPT_SESSIONS = 50;

class AcpAgent implements AgentConnection {
  readonly id: string;
  readonly name: string;
  status: ConnectionStatus = "disconnected";
  detail = "";
  messages: Message[] = [];
  private events = new Emitter<AgentEvents>();
  private store: Store;
  private conn: ClientConnection | null = null;
  private generation = 0;
  private caps: AgentCapabilities = {};
  private authMethods: AuthMethod[] = [];
  private about = "";
  private session: string | null = null;
  private offeredTools = false;
  private prompting = false;
  private queue: Promise<void> = Promise.resolve();
  private notes: string[] = [];
  /** tool call id -> its message */
  private tools = new Map<string, string>();
  private planId: string | null = null;
  /** the message the next chunk of the same kind joins */
  private chunking: { id: string; role: Message["role"]; thought: boolean; mid: string } | null =
    null;
  /** the "…" while a turn runs, kept at the end of the log */
  private waiting: string | null = null;
  private asks = new Map<string, (r: RequestPermissionResponse) => void>();
  private serial = 0;

  constructor(
    private info: AcpAgentInfo,
    private base: string,
    private shell: Shell,
  ) {
    this.id = `acp:${info.id}`;
    this.name = info.name;
    this.store = shell.storeFor(this.id);
  }

  on<K extends keyof AgentEvents>(event: K, listener: (payload: AgentEvents[K]) => void) {
    return this.events.on(event, listener);
  }

  // ---------------------------------------------------------------- the connection

  connect() {
    void this.open();
  }

  disconnect() {
    this.generation++;
    this.close();
    this.setStatus("disconnected", "");
  }

  private close() {
    this.conn?.close();
    this.conn = null;
    this.dropAsks();
    this.endTurn();
  }

  private async open() {
    const gen = ++this.generation;
    this.close();
    this.setStatus("connecting", `Starting ${this.name}…`);
    const exit: { text?: string } = {};
    // the protocol's code loads with the first ACP agent started, not with the app
    const [{ client, PROTOCOL_VERSION }, { createWebSocketStream }] = await Promise.all([
      import("@agentclientprotocol/sdk"),
      import("@agentclientprotocol/sdk/experimental/ws-client"),
    ]);
    if (gen !== this.generation) return;
    const app = client({ name: this.shell.info.name })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (gen === this.generation) this.update(params);
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        gen === this.generation
          ? this.askPermission(params)
          : { outcome: { outcome: "cancelled" as const } },
      )
      .onNotification(
        "_zataku/exit",
        (p: unknown) => (p ?? {}) as ExitParams,
        ({ params }) => {
          exit.text = exitText(this.name, params);
        },
      );
    const conn = app.connect(createWebSocketStream(socketUrl(this.base, this.info.id)));
    this.conn = conn;
    void conn.closed.then(() => {
      if (gen !== this.generation) return;
      this.conn = null;
      this.dropAsks();
      this.endTurn();
      this.setStatus("error", exit.text ?? `${this.name} stopped.`);
    });
    try {
      const init = await conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: this.shell.info.name, version: this.shell.info.version },
      });
      if (gen !== this.generation) return;
      this.caps = init.agentCapabilities ?? {};
      this.authMethods = init.authMethods ?? [];
      const who = init.agentInfo;
      this.about = who ? `${who.title ?? who.name} ${who.version}` : "";
      const saved = this.store.get<Record<string, string>>("sessionIn", {})[this.cwd];
      let loaded = false;
      if (saved && this.caps.loadSession) {
        try {
          await this.loadSession(saved);
          loaded = true;
        } catch {
          // gone: start another
        }
      }
      if (!loaded) await this.newSession();
      if (gen !== this.generation) return;
      this.setStatus("connected", "");
      this.events.emit("sessions", undefined);
    } catch (e) {
      if (gen !== this.generation) return;
      const auth = (e as { code?: unknown } | null)?.code === AUTH_REQUIRED;
      this.setStatus(
        auth ? "attention" : "error",
        auth ? this.signInText() : (exit.text ?? errorText(e)),
      );
    }
  }

  private setStatus(status: ConnectionStatus, detail: string) {
    this.status = status;
    this.detail = detail;
    this.events.emit("status", undefined);
  }

  private signInText() {
    const ways = this.authMethods.map((m) => m.description ?? m.name).filter(Boolean);
    return `${this.name} needs you to sign in first, on the server${ways.length ? `: ${ways.join("; ")}` : ""}.`;
  }

  /** the app's commands, for an agent that takes MCP servers over HTTP */
  /** The app's commands, as an MCP server: over HTTP when the agent takes that, else as the
   *  relay's command that serves them on stdio (which every ACP agent must take). */
  private mcpServers(): McpServer[] {
    const tools = this.shell.agents.toolServer;
    this.offeredTools = false;
    if (!tools) return [];
    this.offeredTools = true;
    if (this.caps.mcpCapabilities?.http)
      return [{ type: "http", name: tools.name, url: tools.url, headers: [] }];
    const stdio = this.info.mcpStdio;
    if (stdio)
      return [
        { name: tools.name, command: stdio.command, args: [...stdio.args, tools.url], env: [] },
      ];
    this.offeredTools = false;
    return [];
  }

  // ---------------------------------------------------------------- sessions

  private async newSession() {
    const conn = this.need();
    const r = await conn.agent.request(methods.agent.session.new, {
      cwd: this.cwd,
      mcpServers: this.mcpServers(),
    });
    this.reset();
    this.session = r.sessionId;
    this.keepSession(r.sessionId);
    this.remember(r.sessionId, {});
    this.events.emit("sessions", undefined);
  }

  /** the session's history comes back as updates, before the answer */
  private async loadSession(id: string) {
    const conn = this.need();
    const was = { session: this.session, messages: this.messages };
    this.reset();
    this.session = id;
    try {
      await conn.agent.request(methods.agent.session.load, {
        sessionId: id,
        cwd: this.cwd,
        mcpServers: this.mcpServers(),
      });
    } catch (e) {
      this.session = was.session;
      this.messages = was.messages;
      this.events.emit("messages", undefined);
      throw e;
    } finally {
      this.chunking = null;
    }
    this.keepSession(id);
    this.events.emit("sessions", undefined);
  }

  private sessionApi: Sessions = (() => {
    const self = this;
    return {
      get current() {
        return self.session ?? "";
      },
      list: () => self.listSessions(),
      create: async () => {
        await self.newSession();
        return self.session!;
      },
      switchTo: async (key: string) => {
        if (key !== self.session) await self.loadSession(key);
      },
    };
  })();

  /** offered when a session can come back */
  get sessions(): Sessions | undefined {
    return this.caps.loadSession ? this.sessionApi : undefined;
  }

  private async listSessions(): Promise<SessionInfo[]> {
    const cwd = this.cwd;
    const mine = this.store
      .get<Remembered[]>("sessions", [])
      .filter((r) => (r.cwd ?? this.info.cwd) === cwd);
    if (!this.caps.sessionCapabilities?.list || !this.conn)
      return mine.map((r) => ({ key: r.id, title: r.title, preview: "", updatedAt: r.updatedAt }));
    const out: SessionInfo[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.conn.agent.request(methods.agent.session.list, {
        cwd,
        ...(cursor ? { cursor } : {}),
      });
      for (const s of r.sessions)
        out.push({
          key: s.sessionId,
          title: s.title || mine.find((m) => m.id === s.sessionId)?.title || "Untitled",
          preview: "",
          updatedAt: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
        });
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return out.toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  /** the sessions started here, for an agent that can't list its own */
  private remember(id: string, change: { title?: string }) {
    const all = this.store.get<Remembered[]>("sessions", []);
    const old = all.find((r) => r.id === id);
    const entry: Remembered = {
      id,
      cwd: old?.cwd ?? this.cwd,
      title: change.title ?? old?.title ?? "New session",
      updatedAt: Date.now(),
    };
    this.store.set("sessions", [entry, ...all.filter((r) => r.id !== id)].slice(0, KEPT_SESSIONS));
  }

  /** the folder it works in: the user's pick, or the server's default */
  get cwd(): string {
    const picked = this.store.get<string>("cwd", "");
    if (!picked) return this.info.cwd;
    const home = this.info.home;
    return home && (picked === "~" || picked.startsWith("~/")) ? home + picked.slice(1) : picked;
  }

  /** the session to come back to, in this folder */
  private keepSession(id: string) {
    this.store.set("sessionIn", { ...this.store.get("sessionIn", {}), [this.cwd]: id });
  }

  private reset() {
    this.messages = [];
    this.tools.clear();
    this.planId = null;
    this.chunking = null;
    this.waiting = null;
    this.events.emit("messages", undefined);
  }

  private need() {
    if (!this.conn) throw new Error(`${this.name} isn't connected.`);
    return this.conn;
  }

  // ---------------------------------------------------------------- turns

  async send(text: string) {
    const line = text.trim();
    if (!line) return;
    if (!this.conn || !this.session || this.status !== "connected")
      throw new Error(`${this.name} isn't connected.`);
    this.push({ role: "user", text: line });
    const mine = this.store.get<Remembered[]>("sessions", []).find((r) => r.id === this.session);
    this.remember(this.session, mine?.title === "New session" ? { title: oneLine(line) } : {});
    const run = this.queue.then(() => this.prompt(line));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async prompt(text: string) {
    const conn = this.conn,
      session = this.session;
    if (!conn || !session) return;
    const prompt: ContentBlock[] = [];
    const notes = this.notes.splice(0);
    if (notes.length)
      prompt.push({
        type: "text",
        text: `(From the app, not typed by the user: ${notes.join(" ")})`,
      });
    prompt.push({ type: "text", text });
    this.prompting = true;
    this.planId = null;
    this.chunking = null;
    this.wait();
    try {
      const r = await conn.agent.request(methods.agent.session.prompt, {
        sessionId: session,
        prompt,
      });
      const why = STOPPED[r.stopReason];
      if (why) this.push({ role: "assistant", text: "", error: why });
    } catch (e) {
      if (this.conn === conn) this.push({ role: "assistant", text: "", error: errorText(e) });
    } finally {
      if (this.session === session) {
        this.endTurn();
        const last = this.messages
          .toReversed()
          .find((m) => m.role === "assistant" && !m.thought && !m.tool && !m.plan && !m.ask);
        this.events.emit("reply", { text: last?.text ?? "" });
      }
    }
  }

  async abort() {
    this.dropAsks();
    if (this.conn && this.session && this.prompting)
      await this.conn.agent.notify(methods.agent.session.cancel, { sessionId: this.session });
  }

  async note(text: string) {
    this.notes.push(text);
    this.push({ role: "user", text, note: true });
  }

  answer(messageId: string, optionId: string | null) {
    const resolve = this.asks.get(messageId);
    if (!resolve) return;
    this.asks.delete(messageId);
    const m = this.messages.find((x) => x.id === messageId);
    if (m?.ask) m.ask = { ...m.ask, answer: optionId ?? "" };
    this.events.emit("messages", undefined);
    resolve(
      optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
  }

  private dropAsks() {
    for (const id of this.asks.keys()) this.answer(id, null); // answering removes it: safe in a Map
  }

  private endTurn() {
    this.prompting = false;
    this.chunking = null;
    if (this.waiting) this.drop(this.waiting);
    this.waiting = null;
    let changed = false;
    for (const m of this.messages)
      if (m.streaming) {
        m.streaming = false;
        changed = true;
      }
    if (changed) this.events.emit("messages", undefined);
  }

  // ---------------------------------------------------------------- what the agent sends

  private update({ sessionId, update: u }: SessionNotification) {
    if (sessionId !== this.session) return;
    switch (u.sessionUpdate) {
      case "user_message_chunk":
        if (!this.prompting) this.chunk("user", u.content, false, u.messageId);
        break;
      case "agent_message_chunk":
        this.chunk("assistant", u.content, false, u.messageId);
        break;
      case "agent_thought_chunk":
        this.chunk("assistant", u.content, true, u.messageId);
        break;
      case "tool_call":
      case "tool_call_update":
        this.tool(u);
        break;
      case "plan":
        this.plan(u.entries);
        break;
      case "plan_removed":
        if (this.planId) this.drop(this.planId);
        this.planId = null;
        break;
      case "session_info_update":
        if (u.title) {
          this.remember(sessionId, { title: u.title });
          this.events.emit("sessions", undefined);
        }
        break;
      case "notice":
        this.add({
          role: "assistant",
          text: [u.title, u.description].filter(Boolean).join(": "),
          note: true,
        });
        break;
      default:
        break; // modes, commands, usage: not shown yet
    }
  }

  private chunk(
    role: Message["role"],
    content: ContentBlock,
    thought: boolean,
    messageId: string | null | undefined,
  ) {
    const text = blockText(content);
    if (!text) return;
    const mid = messageId ?? "";
    const c = this.chunking;
    const last = this.messages.at(-1);
    // the message being streamed is the last one, or the last before the "…"
    const current = last && (last.id !== this.waiting ? last : this.messages.at(-2));
    if (c && c.role === role && c.thought === thought && c.mid === mid && current?.id === c.id) {
      current.text += text;
      this.events.emit("messages", undefined);
      return;
    }
    // the reply's text goes where the "…" was
    const w = this.waiting && last?.id === this.waiting && role === "assistant" && !thought;
    if (w) {
      last.text = text;
      this.waiting = null;
      this.chunking = { id: last.id, role, thought, mid };
      this.events.emit("messages", undefined);
      return;
    }
    const m = this.add({
      role,
      text,
      ...(thought ? { thought: true } : {}),
      ...(this.prompting ? { streaming: true } : {}),
    });
    this.chunking = { id: m.id, role, thought, mid };
  }

  private tool(u: ToolCallUpdate) {
    const id = this.tools.get(u.toolCallId);
    let m = id ? this.messages.find((x) => x.id === id) : undefined;
    if (!m) {
      m = this.add({ role: "assistant", text: "", tool: { title: "A tool", status: "pending" } });
      this.tools.set(u.toolCallId, m.id);
    }
    const t: ToolActivity = { ...m.tool! };
    if (u.title) t.title = u.title;
    if (u.kind) t.kind = u.kind;
    if (u.status) t.status = TOOL_STATUS[u.status];
    if (u.rawInput !== undefined && u.rawInput !== null) t.input = asText(u.rawInput);
    if (u.content?.length) {
      t.output = toolOutput(u.content);
      const images = u.content.flatMap((c) =>
        c.type === "content" && c.content.type === "image"
          ? [`data:${c.content.mimeType};base64,${c.content.data}`]
          : [],
      );
      if (images.length) t.images = images;
    } else if (u.rawOutput !== undefined && u.rawOutput !== null && !t.output)
      t.output = asText(u.rawOutput);
    if (u.locations?.length)
      t.paths = u.locations.map((l) => (l.line ? `${l.path}:${l.line}` : l.path));
    m.tool = t;
    this.events.emit("messages", undefined);
  }

  private plan(entries: PlanEntry[]) {
    const steps = entries.map((e) => ({ text: e.content, status: PLAN_STATUS[e.status] }));
    const m = this.planId ? this.messages.find((x) => x.id === this.planId) : undefined;
    if (m) {
      m.plan = steps;
      this.events.emit("messages", undefined);
    } else this.planId = this.add({ role: "assistant", text: "", plan: steps }).id;
  }

  private askPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const tc = params.toolCall;
    if (this.tools.has(tc.toolCallId)) this.tool(tc);
    const known = this.messages.find((x) => x.id === this.tools.get(tc.toolCallId))?.tool?.title;
    const m = this.add({
      role: "assistant",
      text: "",
      ask: {
        text: `${this.name} asks before it goes on: ${tc.title ?? known ?? "a tool call"}`,
        options: params.options.map((o) => ({
          id: o.optionId,
          label: o.name,
          kind: o.kind.startsWith("allow") ? ("allow" as const) : ("reject" as const),
        })),
      },
    });
    return new Promise((resolve) => this.asks.set(m.id, resolve));
  }

  // ---------------------------------------------------------------- the log

  private push(m: Omit<Message, "id">): Message {
    const msg: Message = { id: `m${++this.serial}`, at: Date.now(), ...m };
    this.messages.push(msg);
    this.events.emit("messages", undefined);
    return msg;
  }

  /** something the agent sent: in a turn, it goes before the "…" */
  private add(m: Omit<Message, "id">): Message {
    if (this.chunking) {
      const prev = this.messages.find((x) => x.id === this.chunking!.id);
      if (prev) prev.streaming = false;
      this.chunking = null;
    }
    const waited = this.waiting;
    if (waited) this.drop(waited);
    const msg = this.push(m);
    if (waited) this.wait();
    return msg;
  }

  private wait() {
    if (!this.prompting) return;
    this.waiting = this.push({ role: "assistant", text: "", streaming: true }).id;
  }

  private drop(id: string) {
    const i = this.messages.findIndex((m) => m.id === id);
    if (i < 0) return;
    this.messages.splice(i, 1);
    if (this.waiting === id) this.waiting = null;
    this.events.emit("messages", undefined);
  }

  // ---------------------------------------------------------------- settings

  settings(el: HTMLElement) {
    const tools = this.shell.agents.toolServer;
    const where = h("input", {
      type: "text",
      spellcheck: "false",
      placeholder: this.info.cwd,
      "aria-label": `The folder ${this.name} works in`,
    });
    where.value = this.store.get<string>("cwd", "");
    const folderForm = h(
      "form.zt-form",
      {},
      h("label", {}, "Works in (a folder on the server)", where),
      h(
        "p.zt-hint",
        {},
        `${this.info.folders ? `One of ${this.info.folders.join(", ")}, or a folder inside one. ` : ""}Left empty, it works in the folder shown. Its sessions are kept per folder.`,
      ),
      h("div.zt-row", {}, h("button", { type: "submit" }, "Use this folder")),
    );
    folderForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const next = where.value.trim().replace(/\/+$/, "");
      if (next === this.store.get<string>("cwd", "")) return;
      this.store.set("cwd", next);
      // its sessions are the folder's: start again there, if it is running
      if (this.status !== "disconnected") void this.open();
    });
    el.append(
      h("p.zt-hint", {}, `${this.about || this.name}, started on the server.`),
      folderForm,
      h(
        "p.zt-hint",
        {},
        !tools
          ? "The app's commands aren't offered to agents here."
          : this.status !== "connected"
            ? "When it runs, it is given the app's commands as tools if it takes MCP servers."
            : this.offeredTools
              ? "It has the app's commands as tools: it can open, move and resize panels, and switch the theme."
              : "It isn't given the app's commands: the server has no way to hand them to it.",
      ),
      h(
        "div.zt-row",
        {},
        h("button", { type: "button", onclick: () => void this.open() }, "Restart"),
      ),
    );
  }
}

function socketUrl(base: string, id: string) {
  const u = new URL(`${base}/${encodeURIComponent(id)}`, location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.href;
}

function exitText(name: string, p: ExitParams) {
  const why = (p.stderr ?? "").trim().split("\n").slice(-3).join(" ").slice(0, 400);
  if (why.startsWith("it couldn't start")) return `${name} ${why}`;
  const how = p.signal ? `was stopped (${p.signal})` : p.code ? `exited with ${p.code}` : "stopped";
  return `${name} ${how}${why ? `: ${why}` : "."}`;
}

/** a content block as text for the log */
function blockText(b: ContentBlock): string {
  switch (b.type) {
    case "text":
      return b.text;
    case "resource_link":
      return `[${b.title ?? b.name}](${b.uri})`;
    case "resource":
      return "text" in b.resource ? b.resource.text : `[${b.resource.uri}]`;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}

function toolOutput(content: ToolCallContent[]): string {
  return clip(
    content
      .map((c) => {
        switch (c.type) {
          case "content":
            return blockText(c.content);
          case "diff":
            return [
              `${c.path}`,
              ...(c.oldText ?? "")
                .split("\n")
                .filter(Boolean)
                .map((l) => `- ${l}`),
              ...c.newText
                .split("\n")
                .filter(Boolean)
                .map((l) => `+ ${l}`),
            ].join("\n");
          case "terminal":
            return `(terminal ${c.terminalId})`;
          default:
            return "";
        }
      })
      .filter(Boolean)
      .join("\n\n"),
  );
}

function asText(v: unknown): string {
  if (typeof v === "string") return clip(v);
  try {
    return clip(JSON.stringify(v, null, 2));
  } catch {
    return String(v);
  }
}

function clip(s: string) {
  return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}\n…` : s;
}

function oneLine(s: string) {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}
