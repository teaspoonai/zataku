import { Emitter } from "../../src/core/emitter";
import { h } from "../../src/core/dom";
import type { Plugin } from "../../src/core/shell";
import type { Store } from "../../src/core/store";
import type {
  AgentConnection,
  AgentEvents,
  AppRef,
  ConnectionStatus,
  Message,
  SessionInfo,
  Sessions,
  Voice,
  VoiceStatus,
} from "../../src/agent/types";
import { GatewayClient, errorText, type GatewayStatus } from "./gateway";
import { NOTE_PREFIX, OpenClawChat, canonicalKey, sameSession } from "./chat";
import { changedTitle, createSession, listSessions } from "./sessions";
import { TalkRelay, type SpeechTap, type TalkStatus } from "./talk";
import { closeVoice, createVoiceState, updateVoice, type VoiceState } from "./conversation";
import { openclawAppBackend } from "./apps";

// An OpenClaw agent, reached as its Control UI reaches it: one WebSocket to the gateway.
//   chat      typed turns and their streamed replies (chat.ts)
//   sessions  the gateway's conversations: pick one, start another (sessions.ts)
//   voice     realtime Talk through the gateway relay (talk.ts); its captions join the log
//   apps      MCP App views of tools the agent called (apps.ts; needs mcp.apps.enabled)
//   notes     context for the agent's next turn, as system events
// A browser is a device to the gateway: the first connection needs the gateway token, or an
// approval on the gateway host (`openclaw devices approve <id>`); after that the gateway hands the
// browser its own token. The page's origin must be in the gateway's `allowedOrigins`.

export interface OpenClawOptions {
  /** the gateway's WebSocket URL when none was saved (default ws://127.0.0.1:18789) */
  url?: string;
  /** the name shown for the agent */
  name?: string;
  id?: string;
}

const DEFAULT_URL = "ws://127.0.0.1:18789";

export function openclaw(opts: OpenClawOptions = {}): Plugin {
  const id = opts.id ?? "openclaw";
  return {
    id,
    setup: (shell) => shell.agents.register(new OpenClawAgent(id, opts, shell.storeFor(id))),
  };
}

const STATUS: Record<GatewayStatus, ConnectionStatus> = {
  disconnected: "disconnected",
  connecting: "connecting",
  connected: "connected",
  pairing: "attention",
  error: "error",
};

class OpenClawAgent implements AgentConnection {
  readonly name: string;
  private events = new Emitter<AgentEvents>();
  private gw = new GatewayClient();
  private chat: OpenClawChat;
  private talk: TalkRelay;
  private voiceState: VoiceState = createVoiceState();
  private voiceStatus: TalkStatus = "idle";
  private voiceDetail = "";
  private micLevel = 0;
  private taps = new Set<SpeechTap>();
  private speakTimer = 0;
  private wasSpeaking = false;
  private token = ""; // typed by the user: used to connect, never saved

  constructor(
    readonly id: string,
    opts: OpenClawOptions,
    private store: Store,
  ) {
    this.name = opts.name ?? "OpenClaw";
    this.defaultUrl = opts.url ?? DEFAULT_URL;
    this.chat = new OpenClawChat(this.gw, store.get("session", "main"));
    (this.sessions as { current: string }).current = canonicalKey(this.chat.sessionKey);
    this.chat.onChange = () => this.events.emit("messages", undefined);
    this.chat.onReply = (text) => this.events.emit("reply", { text });
    this.talk = new TalkRelay(this.gw, this.chat.sessionKey, {
      onStatus: (s, detail) => this.onTalkStatus(s, detail),
      onTranscript: (t) => {
        this.voiceState = updateVoice(this.voiceState, { ...t, nowMs: Date.now() });
        this.events.emit("messages", undefined);
      },
      onLevel: (level) => {
        this.micLevel = level;
        this.events.emit("voice", undefined);
      },
    });
    this.talk.player.taps.add((samples, rate, when, ctx) => {
      for (const tap of this.taps) tap(samples, rate, when, ctx);
    });
    this.gw.onStatus = (status) => {
      if (status === "connected") {
        void this.chat.attach().catch((e) => console.warn("[openclaw] history", errorText(e)));
        void this.gw.request("sessions.subscribe", {}).catch(() => undefined);
      } else if (this.talk.active) this.talk.stop();
      this.events.emit("status", undefined);
    };
    this.gw.addEventListener((e) => {
      if (changedTitle(e)) this.events.emit("sessions", undefined); // a session was (re)named
    });
  }

  private defaultUrl: string;
  private get url() {
    return this.store.get("url", this.defaultUrl);
  }

  get status() {
    return STATUS[this.gw.status];
  }
  get detail() {
    if (this.gw.status === "connected") return "";
    if (this.gw.status === "connecting") return `Connecting to ${this.gw.gatewayUrl}…`;
    return this.gw.detail;
  }

  get messages(): readonly Message[] {
    const spoken = this.voiceState.entries;
    if (!spoken.length) return this.chat.messages;
    return [
      ...this.chat.messages,
      ...spoken.map((e): Message => ({
        id: `voice-${e.id}`,
        role: e.role,
        text: e.text,
        voice: true,
        streaming: e.isStreaming,
      })),
    ];
  }

  on<K extends keyof AgentEvents>(event: K, listener: (payload: AgentEvents[K]) => void) {
    return this.events.on(event, listener);
  }

  connect() {
    this.gw.connect(this.url, this.token);
  }
  disconnect() {
    this.talk.stop();
    this.gw.disconnect();
  }

  async send(text: string) {
    await this.chat.send(text);
  }
  abort() {
    return this.chat.abort();
  }

  /** context for the agent's next turn: a system event in the session (no reply is asked for) */
  async note(text: string) {
    const line = `${NOTE_PREFIX} ${text}`;
    await this.gw.request("system-event", {
      text: line,
      idempotencyKey: crypto.randomUUID(),
      ...(sameSession(this.chat.sessionKey, "main") ? {} : { sessionKey: this.chat.sessionKey }),
    });
    this.chat.addNote(line);
  }

  appBackend(app: AppRef) {
    return openclawAppBackend(this.gw, this.chat.sessionKey, app.id);
  }

  // ---------------------------------------------------------------- sessions

  readonly sessions: Sessions = {
    current: canonicalKey("main"), // the gateway's full key, as its list names sessions
    list: async (): Promise<SessionInfo[]> => {
      const { rows } = await listSessions(this.gw, { current: this.chat.sessionKey });
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    create: () => createSession(this.gw, this.chat.sessionKey),
    switchTo: async (key: string) => {
      if (this.talk.active) this.talk.stop();
      this.store.set("session", key);
      this.talk.sessionKey = key;
      (this.sessions as { current: string }).current = canonicalKey(key);
      this.voiceState = createVoiceState();
      this.events.emit("sessions", undefined);
      await this.chat.switchTo(key);
    },
  };

  // ---------------------------------------------------------------- voice

  readonly voice: Voice = (() => {
    const self = this;
    return {
      get status(): VoiceStatus {
        return self.voiceStatus === "listening" && self.talk.player.isPlaying
          ? "speaking"
          : self.voiceStatus;
      },
      get detail() {
        return self.voiceDetail;
      },
      get inputLevel() {
        return self.micLevel;
      },
      outputLevel: () => self.talk.player.level(),
      start: () => {
        self.voiceState = createVoiceState();
        return self.talk.start();
      },
      stop: () => self.talk.stop(),
      tap: (listener: SpeechTap) => {
        self.taps.add(listener);
        return () => {
          self.taps.delete(listener);
        };
      },
    };
  })();

  private onTalkStatus(status: TalkStatus, detail?: string) {
    const was = this.voiceStatus;
    this.voiceStatus = status;
    this.voiceDetail = detail ?? "";
    window.clearInterval(this.speakTimer);
    if (status === "listening" || status === "thinking") {
      // "speaking" is the player's doing, not the relay's: watched while the call is up
      this.speakTimer = window.setInterval(() => {
        const speaking = this.talk.player.isPlaying;
        if (speaking !== this.wasSpeaking) {
          this.wasSpeaking = speaking;
          this.events.emit("voice", undefined);
        }
      }, 100);
    }
    if ((status === "idle" || status === "error") && was !== "idle" && was !== "error") {
      // the call is over: what was said is in the session's history now
      this.voiceState = closeVoice(this.voiceState);
      if (this.gw.connected)
        void this.chat
          .loadHistory()
          .then(() => {
            this.voiceState = createVoiceState();
            this.events.emit("messages", undefined);
          })
          .catch(() => undefined);
    }
    this.events.emit("voice", undefined);
  }

  // ---------------------------------------------------------------- settings

  settings(el: HTMLElement) {
    const url = h("input", {
      type: "url",
      value: this.url,
      placeholder: this.defaultUrl,
      spellcheck: "false",
      "aria-label": "Gateway URL",
    });
    const token = h("input", {
      type: "password",
      placeholder: "only for the first connection",
      autocomplete: "off",
      "aria-label": "Gateway token",
    });
    const state = h("p.zt-hint");
    const connect = h("button.zt-primary", { type: "submit" }, "Connect");
    const form = h(
      "form.zt-form",
      {},
      h("label", {}, "Gateway", url),
      h("label", {}, "Token", token),
      h(
        "div.zt-row",
        {},
        connect,
        h("button", { type: "button", onclick: () => this.gw.disconnect() }, "Disconnect"),
      ),
      state,
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      this.store.set("url", url.value.trim() || this.defaultUrl);
      this.token = token.value.trim();
      token.value = "";
      this.connect();
    });
    const draw = () => {
      const version = this.gw.hello?.server?.version;
      state.textContent =
        this.gw.status === "connected"
          ? `Connected${version ? ` (OpenClaw ${version})` : ""}.`
          : this.detail || "Not connected.";
      state.classList.toggle("zt-error", this.gw.status === "error");
    };
    draw();
    el.append(form);
    return this.events.on("status", draw);
  }
}
