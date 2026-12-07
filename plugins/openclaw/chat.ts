import type { Message, AppRef } from "../../src/agent/types";
import type { GatewayClient, GatewayEvent } from "./gateway";
import { errorText } from "./gateway";

// Typed chat with the OpenClaw agent, as the Control UI does it:
//   -> chat.history {sessionKey, limit}                      <- {messages, sessionId}
//   -> chat.send {sessionKey, message, deliver:false, idempotencyKey}   <- {runId, status}
//   <- event chat {runId, sessionKey, seq, state: status | delta | final | aborted | error,
//        deltaText, replace, message:{role, content:[{type:"text", text}]}, errorMessage}
// A delta replaces the text when `replace`, else appends; when the cumulative `message` disagrees
// with what streamed, it wins. Chat events come to every operator connection, so replies to
// other clients in the same session (the Control UI, voice consults) show up too.
//
// MCP App views: a tool with a ui:// resource leaves a preview on its result,
//   {role:"toolResult", details:{mcpAppPreview:{kind:"canvas", view:{id, title},
//     presentation:{preferred_height}, mcpApp:{viewId, serverName, toolName, uiResourceUri}}}}
// which goes into the log where the tool call was, as a message with `app`. Tool results are in
// the history; the live transcript (sessions.messages.subscribe -> event session.message) may
// carry them or not, depending on the gateway. So after a run that wrote more than its reply, the
// history is loaded again once nothing is streaming: an app that came live stays (same id), and
// local notes are merged back in by time.

/** notes this app writes for the agent start with this, so they can be shown as notes */
export const NOTE_PREFIX = "[app]";

const HISTORY_LIMIT = 80;

export class OpenClawChat {
  messages: Message[] = [];
  onChange: () => void = () => {};
  /** a reply to something sent from here finished */
  onReply: (text: string, runId: string) => void = () => {};
  private runs = new Map<string, Message>(); // runId -> the assistant message it fills
  private mine = new Set<string>(); // runs started from here
  private raw = new Map<string, string>(); // runId -> the run's text as the gateway streams it
  private cut = new Map<string, string>(); // runId -> its text already shown above an app
  private subscribed: string | null = null;
  private notes: Message[] = []; // local notes in this session, kept across reloads
  private entries = 0; // transcript entries other than the user's since the last reply ended
  private refreshWanted = false;

  constructor(
    private gw: GatewayClient,
    public sessionKey = "main",
  ) {
    gw.addEventListener((e) => this.onEvent(e));
  }

  get streaming() {
    return [...this.runs.values()].some((m) => m.streaming);
  }

  /** a (new) connection: the session's entries live again, and its history */
  async attach() {
    this.subscribed = null; // a subscription doesn't outlive its connection
    await this.subscribe();
    await this.loadHistory();
  }

  async loadHistory() {
    const key = this.sessionKey;
    const res = await this.gw.request<{ messages?: unknown[] }>("chat.history", {
      sessionKey: key,
      limit: HISTORY_LIMIT,
    });
    if (key !== this.sessionKey) return; // switched meanwhile
    const list: Message[] = [];
    for (const m of res?.messages ?? []) {
      const r = m as Record<string, any>;
      const at = Number(r.timestamp ?? r.__openclaw?.recordTimestampMs) || undefined;
      const app = appFromToolResult(r);
      if (app) {
        if (!list.some((x) => x.app?.id === app.id)) list.push({ ...appMessage(app), at });
        continue;
      }
      if (r.role !== "user" && r.role !== "assistant") continue;
      const text = extractText(r).trim();
      if (!text) continue;
      list.push({
        id: String(r.__openclaw?.id ?? r.id ?? `h-${list.length}`),
        role: r.role,
        text,
        at,
        ...(r.provenance?.kind === "realtime_voice" ? { voice: true } : {}),
        ...(r.role === "user" && text.startsWith(NOTE_PREFIX) ? { note: true } : {}),
      });
    }
    for (const n of this.notes) {
      // local notes back in by time
      const i = list.findIndex((x) => (x.at ?? 0) > (n.at ?? 0));
      list.splice(i < 0 ? list.length : i, 0, n);
    }
    this.messages = list;
    this.runs.clear();
    this.raw.clear();
    this.cut.clear();
    this.onChange();
  }

  private async subscribe() {
    const key = canonicalKey(this.sessionKey);
    if (this.subscribed === key) return;
    const old = this.subscribed;
    this.subscribed = key;
    if (old) this.gw.request("sessions.messages.unsubscribe", { key: old }).catch(() => undefined);
    await this.gw.request("sessions.messages.subscribe", { key }).catch(() => {
      if (this.subscribed === key) this.subscribed = null;
    });
  }

  /** send a typed message; resolves once the gateway has started the run */
  async send(text: string): Promise<string | undefined> {
    const message = text.trim();
    if (!message) return undefined;
    const runId = crypto.randomUUID();
    this.messages.push({
      id: `u-${runId}`,
      role: "user",
      text: message,
      at: Date.now(),
      ...(message.startsWith(NOTE_PREFIX) ? { note: true } : {}),
    });
    this.mine.add(runId);
    this.assistant(runId); // the reply's place, right under the question
    this.onChange();
    try {
      const ack = await this.gw.request<{ runId?: string }>("chat.send", {
        sessionKey: this.sessionKey,
        message,
        deliver: false,
        idempotencyKey: runId,
      });
      if (ack?.runId && ack.runId !== runId) {
        // the gateway named the run itself
        const m = this.runs.get(runId)!;
        this.runs.delete(runId);
        this.runs.set(ack.runId, m);
        this.mine.add(ack.runId);
        return ack.runId;
      }
      return runId;
    } catch (e) {
      const m = this.runs.get(runId);
      if (m) {
        m.streaming = false;
        m.error = errorText(e);
      }
      this.onChange();
      throw e;
    }
  }

  /** talk in another session: its history replaces the log */
  async switchTo(key: string) {
    this.runs.clear();
    this.mine.clear();
    this.raw.clear();
    this.cut.clear();
    this.notes = [];
    this.entries = 0;
    this.refreshWanted = false;
    this.sessionKey = key;
    this.messages = [];
    this.onChange();
    await this.subscribe();
    await this.loadHistory();
  }

  /** a local note in the log (what the app told the agent without asking for a reply) */
  addNote(text: string) {
    const note: Message = {
      id: `n-${crypto.randomUUID()}`,
      role: "user",
      text,
      note: true,
      at: Date.now(),
    };
    this.notes.push(note);
    this.messages.push(note);
    this.onChange();
  }

  /** stop every reply that is arriving */
  async abort() {
    await Promise.all(
      [...this.runs]
        .filter(([, m]) => m.streaming)
        .map(([runId]) =>
          this.gw
            .request("chat.abort", { sessionKey: this.sessionKey, runId })
            .catch(() => undefined),
        ),
    );
  }

  private assistant(runId: string) {
    let m = this.runs.get(runId);
    if (!m) {
      m = { id: `a-${runId}`, role: "assistant", text: "", streaming: true, at: Date.now() };
      this.runs.set(runId, m);
      this.messages.push(m);
    }
    return m;
  }

  private onEvent(e: GatewayEvent) {
    if (e.event === "session.message") {
      this.onTranscript(e.payload);
      return;
    }
    if (e.event !== "chat") return;
    const p = e.payload as Record<string, any> | undefined;
    if (!p || typeof p.runId !== "string" || !sameSession(p.sessionKey, this.sessionKey)) return;
    const state = p.state;
    if (state === "status") return;
    if (!this.runs.has(p.runId) && state !== "delta" && state !== "final") return; // someone else's ended run
    const m = this.assistant(p.runId);
    if (state === "delta") {
      const prev = this.raw.get(p.runId) ?? "";
      const snapshot = p.message == null ? null : extractText(p.message);
      let next = prev;
      if (typeof p.deltaText === "string") {
        if (p.replace === true) next = p.deltaText;
        else if (prev === "" && snapshot !== null) next = snapshot;
        else if (
          snapshot !== null &&
          (snapshot.length - p.deltaText.length !== prev.length || !snapshot.startsWith(prev))
        )
          next = snapshot;
        else next = prev + p.deltaText;
      } else if (snapshot !== null) next = snapshot;
      this.raw.set(p.runId, next);
      m.text = this.below(p.runId, next);
    } else if (state === "final") {
      const raw = (p.message ? extractText(p.message) : "") || this.raw.get(p.runId) || "";
      const cut = this.cut.get(p.runId);
      m.text = this.below(p.runId, raw);
      m.streaming = false;
      if (this.entries >= 2) this.refreshWanted = true; // more than the reply was written
      this.entries = 0;
      const said = cut ? (raw.startsWith(cut) ? raw : `${cut}\n\n${m.text}`).trim() : m.text;
      if (!m.text) this.drop(p.runId); // a tool-only turn, or nothing after an app
      if (said && this.mine.has(p.runId)) this.onReply(said, p.runId);
    } else if (state === "aborted" || state === "error") {
      m.streaming = false;
      if (state === "error" || !m.text)
        m.error = p.errorMessage || (state === "aborted" ? "Stopped." : "Failed.");
    }
    this.onChange();
    if (state !== "delta") this.refreshWhenIdle();
  }

  /** the wanted history reload, once no reply is streaming (it would lose one mid-stream) */
  private refreshWhenIdle() {
    if (!this.refreshWanted || this.streaming) return;
    this.refreshWanted = false;
    this.loadHistory().catch(() => undefined);
  }

  /** a run's text below its app: without what was already shown above it */
  private below(runId: string, raw: string) {
    const cut = this.cut.get(runId);
    return cut && raw.startsWith(cut) ? raw.slice(cut.length).replace(/^\s+/, "") : raw;
  }

  /** a transcript entry as it's written: an app goes in where its tool call was */
  private onTranscript(payload: unknown) {
    const p = payload as Record<string, any> | undefined;
    if (!p || !sameSession(p.sessionKey, this.sessionKey)) return;
    if (p.message?.role && p.message.role !== "user") this.entries++;
    const app = appFromToolResult(p.message);
    if (!app || this.messages.some((x) => x.app?.id === app.id)) return;
    const item = appMessage(app);
    const runId = typeof p.runId === "string" ? p.runId : "";
    const m =
      (runId && this.runs.get(runId)) ||
      [...this.messages].reverse().find((x) => x.role === "assistant" && x.streaming);
    const at = m ? this.messages.indexOf(m) : -1;
    if (!m || at < 0) this.messages.push(item);
    else if (!m.text.trim() || !m.streaming)
      this.messages.splice(at, 0, item); // before the reply's words
    else {
      // what was said so far stays above it; the rest of the run goes below
      const run =
        runId && this.runs.get(runId) === m ? runId : [...this.runs].find(([, x]) => x === m)?.[0];
      const rest: Message = {
        id: `${m.id}+${app.id}`,
        role: "assistant",
        text: "",
        streaming: true,
      };
      m.streaming = false;
      this.messages.splice(at + 1, 0, item, rest);
      if (run) {
        this.cut.set(run, this.raw.get(run) ?? m.text);
        this.runs.set(run, rest);
      }
    }
    this.onChange();
  }

  private drop(runId: string) {
    const m = this.runs.get(runId);
    this.runs.delete(runId);
    this.messages = this.messages.filter((x) => x !== m);
  }
}

function appMessage(app: AppRef): Message {
  return { id: `app-${app.id}`, role: "assistant", text: "", app };
}

/** the MCP App view a tool result opened, if it has one */
export function appFromToolResult(entry: unknown): AppRef | null {
  const r = entry as Record<string, any> | null | undefined;
  if (!r || typeof r !== "object") return null;
  const role = typeof r.role === "string" ? r.role.toLowerCase() : "";
  if (!["toolresult", "tool_result", "tool", "function"].includes(role)) return null;
  const preview = r.details?.mcpAppPreview;
  const viewId = preview?.mcpApp?.viewId;
  if (
    preview?.kind !== "canvas" ||
    typeof viewId !== "string" ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(viewId)
  )
    return null;
  if (preview.view?.id !== viewId) return null;
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined;
  const height = Number(
    preview.presentation?.preferred_height ?? preview.presentation?.preferredHeight,
  );
  return {
    id: viewId,
    title:
      str(preview.presentation?.title) ??
      str(preview.view?.title) ??
      str(preview.mcpApp.toolName) ??
      "App",
    server: str(preview.mcpApp.serverName),
    tool: str(preview.mcpApp.toolName),
    resourceUri: str(preview.mcpApp.uiResourceUri),
    ...(Number.isFinite(height) && height >= 48
      ? { preferredHeight: Math.min(1200, Math.trunc(height)) }
      : {}),
  };
}

/** "main" and "agent:main:main" are the same session */
export function sameSession(a: unknown, b: string) {
  return typeof a === "string" && canonicalKey(a) === canonicalKey(b);
}

/** the gateway's full key: "main" -> "agent:main:main" */
export function canonicalKey(k: string) {
  return k.includes(":") ? k : `agent:main:${k}`;
}

export function extractText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const r = message as Record<string, unknown>;
  if (typeof r.text === "string") return r.text;
  if (typeof r.content === "string") return r.content;
  const content = Array.isArray(r.content) ? r.content : [];
  return content
    .map((b) =>
      b &&
      typeof b === "object" &&
      (b as any).type === "text" &&
      typeof (b as any).text === "string"
        ? (b as any).text
        : "",
    )
    .join("");
}
