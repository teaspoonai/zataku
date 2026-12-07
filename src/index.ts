// The public surface: what an app or a plugin imports.

export { createShell, Shell, type Plugin, type ShellOptions } from "./core/shell";
export { Emitter, type Unsubscribe } from "./core/emitter";
export { createStore, type Store } from "./core/store";
export { h, fill, errorText } from "./core/dom";
export { CommandRegistry, type Command } from "./core/commands";

export { PanelManager, Panel } from "./panels/manager";
export type { PanelType, PanelContext, PanelMode, OpenOptions, Rect } from "./panels/types";

export { AgentHub } from "./agent/hub";
export type {
  AgentConnection,
  AgentEvents,
  AppRef,
  ConnectionStatus,
  Message,
  SessionInfo,
  Sessions,
  Voice,
  VoiceStatus,
} from "./agent/types";

export { AppView, type AppViewOptions } from "./apps/view";
export type { McpAppBackend, AppResource, ToolResult } from "./apps/types";
export { buildCsp, sandboxUrlFor } from "./apps/sandbox";

export { chat, CHAT_PANEL, SETTINGS_PANEL, type ChatOptions } from "./chat/plugin";
export { renderMarkdown } from "./chat/markdown";

export { agentCommands, type AgentCommandsOptions } from "./bridge/plugin";
export { ThemeManager, SYSTEM, type ThemeChoice } from "./theme/manager";
export { fromVSCode, ThemeError } from "./theme/vscode";
export type { Theme, ThemeColors } from "./theme/types";
