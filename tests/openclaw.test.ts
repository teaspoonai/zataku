import { describe, expect, it } from "vitest";
import {
  appFromToolResult,
  canonicalKey,
  extractText,
  sameSession,
} from "../plugins/openclaw/chat";
import { resolveSandboxUrl } from "../plugins/openclaw/apps";
import { sessionTitle } from "../plugins/openclaw/sessions";
import { closeVoice, createVoiceState, updateVoice } from "../plugins/openclaw/conversation";

const preview = (over: Record<string, unknown> = {}) => ({
  role: "toolResult",
  details: {
    mcpAppPreview: {
      kind: "canvas",
      view: { id: "mcp-app-1", title: "Counter" },
      presentation: { preferred_height: 300 },
      mcpApp: {
        viewId: "mcp-app-1",
        serverName: "demo",
        toolName: "show_counter",
        uiResourceUri: "ui://demo/counter.html",
      },
      ...over,
    },
  },
});

describe("MCP App previews on tool results", () => {
  it("reads the view a tool result opened", () => {
    expect(appFromToolResult(preview())).toEqual({
      id: "mcp-app-1",
      title: "Counter",
      server: "demo",
      tool: "show_counter",
      resourceUri: "ui://demo/counter.html",
      preferredHeight: 300,
    });
  });
  it("ignores other messages and mismatched or odd view ids", () => {
    expect(appFromToolResult({ role: "assistant", details: preview().details })).toBeNull();
    expect(appFromToolResult({ role: "toolResult", details: {} })).toBeNull();
    expect(appFromToolResult(preview({ view: { id: "another" } }))).toBeNull();
    expect(
      appFromToolResult(preview({ view: { id: "../x" }, mcpApp: { viewId: "../x" } })),
    ).toBeNull();
    expect(appFromToolResult(null)).toBeNull();
  });
});

describe("the gateway's app sandbox address", () => {
  const gw = "ws://192.168.1.10:18789",
    page = "http://localhost:5273";
  it("is the gateway's host at the sandbox port", () => {
    expect(resolveSandboxUrl("/mcp-app-sandbox?csp=x", 18790, undefined, gw, page)).toBe(
      "http://192.168.1.10:18790/mcp-app-sandbox?csp=x",
    );
  });
  it("or the configured sandbox origin", () => {
    expect(resolveSandboxUrl("/mcp-app-sandbox", 18790, "https://apps.example.com", gw, page)).toBe(
      "https://apps.example.com/mcp-app-sandbox",
    );
  });
  it("never the page's origin, the gateway's, another host or another path", () => {
    expect(() => resolveSandboxUrl("/mcp-app-sandbox", 18789, undefined, gw, page)).toThrow();
    expect(() =>
      resolveSandboxUrl("/mcp-app-sandbox", 5273, undefined, "ws://localhost:18789", page),
    ).toThrow();
    expect(() =>
      resolveSandboxUrl("https://evil.test/mcp-app-sandbox", 18790, undefined, gw, page),
    ).toThrow();
    expect(() => resolveSandboxUrl("/other", 18790, undefined, gw, page)).toThrow();
    expect(() => resolveSandboxUrl("/mcp-app-sandbox", 0, undefined, gw, page)).toThrow();
  });
});

describe("sessions", () => {
  it("treats main and its full key as one session", () => {
    expect(canonicalKey("main")).toBe("agent:main:main");
    expect(sameSession("agent:main:main", "main")).toBe(true);
    expect(sameSession("agent:main:other", "main")).toBe(false);
  });
  it("names a session from its label, its first message, or its key", () => {
    expect(sessionTitle("agent:main:main")).toBe("Main session");
    expect(sessionTitle("agent:main:dashboard:1", { displayName: "Trip plans" })).toBe(
      "Trip plans",
    );
    expect(sessionTitle("agent:main:x1", { derivedTitle: "What's the weather" })).toBe(
      "What's the weather",
    );
    expect(sessionTitle("agent:main:dashboard:abc")).toBe("New session");
  });
  it("reads text from the message shapes the gateway sends", () => {
    expect(
      extractText({
        content: [{ type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }],
      }),
    ).toBe("ab");
    expect(extractText({ text: "t" })).toBe("t");
    expect(extractText(null)).toBe("");
  });
});

describe("voice captions", () => {
  it("joins an assistant's fragments and lets its final restate them", () => {
    let s = createVoiceState();
    s = updateVoice(s, { role: "assistant", text: "Hello", final: false });
    s = updateVoice(s, { role: "assistant", text: " there", final: false });
    expect(s.entries.map((e) => e.text)).toEqual(["Hello there"]);
    s = updateVoice(s, { role: "assistant", text: "Hello there.", final: true });
    expect(s.entries.map((e) => [e.text, e.isStreaming])).toEqual([["Hello there.", false]]);
  });
  it("starts a new entry when the other side speaks, and closes what is open", () => {
    let s = createVoiceState();
    s = updateVoice(s, { role: "user", text: "Hi", final: true, nowMs: 0 });
    s = updateVoice(s, { role: "assistant", text: "Hey", final: false });
    expect(s.entries.map((e) => e.role)).toEqual(["user", "assistant"]);
    expect(closeVoice(s).entries.every((e) => !e.isStreaming)).toBe(true);
  });
});
