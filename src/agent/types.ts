import type { Unsubscribe } from "../core/emitter";
import type { McpAppBackend } from "../apps/types";

// What the shell needs from an agent, whatever is behind it. A plugin implements AgentConnection
// for its backend and registers it with the shell's AgentHub; the chat panel, the voice button
// and app panels work against this interface only.
//
// Required: a status, a message log, and send(). Everything else is a capability the UI offers
// only when it is there: sessions, voice, apps, context notes, settings.

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "attention" | "error";

/** An MCP App view the agent opened by calling a tool that has one (SEP-1865). */
export interface AppRef {
  /** unique in the conversation; names the view to the backend */
  id: string;
  title: string;
  /** where it came from, for the title bar and the consent prompts */
  server?: string | undefined;
  tool?: string | undefined;
  resourceUri?: string | undefined;
  /** the height it would like in the chat log, CSS pixels */
  preferredHeight?: number;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** still arriving */
  streaming?: boolean;
  error?: string;
  /** said aloud in a voice call */
  voice?: boolean;
  /** context the app gave the agent (not something the user typed): shown small */
  note?: boolean;
  /** an app view in place of text */
  app?: AppRef;
  /** when it was written, ms */
  at?: number | undefined;
}

export interface SessionInfo {
  key: string;
  title: string;
  /** the last message, one line */
  preview: string;
  updatedAt: number;
}

/** Conversations kept by the backend: pick one, or start another. */
export interface Sessions {
  readonly current: string;
  list(): Promise<SessionInfo[]>;
  create(): Promise<string>;
  switchTo(key: string): Promise<void>;
}

export type VoiceStatus = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

/** A spoken conversation with the agent. What is said shows up in `messages` (voice: true). */
export interface Voice {
  readonly status: VoiceStatus;
  readonly detail: string;
  start(): Promise<void>;
  stop(): void;
  /** the microphone's level, 0..1 */
  readonly inputLevel: number;
  /** the level of the agent's voice as it plays, 0..1 */
  outputLevel(): number;
  /** the agent's speech as it is queued to play: for anything that follows the sound (a mouth, a
   *  visualiser). `when` is the AudioContext time the samples start at. */
  tap?(
    listener: (
      samples: Float32Array,
      sampleRate: number,
      when: number,
      context: AudioContext,
    ) => void,
  ): Unsubscribe;
}

export interface AgentEvents extends Record<string, unknown> {
  /** the messages changed */
  messages: void;
  status: void;
  /** a reply to something sent from here finished */
  reply: { text: string };
  /** the voice call's status or levels changed */
  voice: void;
  /** the sessions, or which one is current, changed */
  sessions: void;
}

export interface AgentConnection {
  readonly id: string;
  readonly name: string;
  readonly status: ConnectionStatus;
  /** why, or what to do about it: shown under the log */
  readonly detail: string;
  readonly messages: readonly Message[];

  on<K extends keyof AgentEvents>(
    event: K,
    listener: (payload: AgentEvents[K]) => void,
  ): Unsubscribe;

  /** start connecting, and keep connected (called when the agent becomes the active one) */
  connect(): void;
  disconnect(): void;

  /** say something to the agent as the user */
  send(text: string): Promise<void>;
  /** stop the reply that is arriving */
  abort?(): Promise<void>;
  /** tell the agent something without asking for a reply: it has it for its next turn */
  note?(text: string): Promise<void>;

  readonly sessions?: Sessions;
  readonly voice?: Voice;
  /** what an app view talks to (its HTML, its tools); absent when the backend has no apps */
  appBackend?(app: AppRef): McpAppBackend;
  /** build the connection's settings into `el`; the returned function runs when they close */
  settings?(el: HTMLElement): void | (() => void);
}
