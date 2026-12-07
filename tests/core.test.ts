import { describe, expect, it, vi } from "vitest";
import { createStore } from "../src/core/store";
import { Emitter } from "../src/core/emitter";
import { createShell } from "../src/core/shell";
import { buildCsp, cspSources, sandboxUrlFor } from "../src/apps/sandbox";
import type { AgentConnection } from "../src/agent/types";

describe("store", () => {
  it("keeps values per scope and falls back", () => {
    const store = createStore("t", null);
    store.scope("a").set("k", { n: 1 });
    expect(store.scope("a").get("k", null)).toEqual({ n: 1 });
    expect(store.scope("b").get("k", "none")).toBe("none");
    store.scope("a").remove("k");
    expect(store.scope("a").get("k", "gone")).toBe("gone");
  });
});

describe("emitter", () => {
  it("unsubscribes, and one failing listener doesn't stop the rest", () => {
    const e = new Emitter<{ x: number }>(),
      seen: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    e.on("x", () => {
      throw new Error("boom");
    });
    const off = e.on("x", (n) => seen.push(n));
    e.emit("x", 1);
    off();
    e.emit("x", 2);
    expect(seen).toEqual([1]);
    error.mockRestore();
  });
});

describe("app sandbox policy", () => {
  it("allows no network unless the app declared it", () => {
    const csp = buildCsp(undefined);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
  });
  it("adds declared domains and drops ones that could break out of the header", () => {
    expect(
      cspSources(["https://api.example.com", "https://x.test; script-src *", "a b", 3, ""]),
    ).toEqual(["https://api.example.com"]);
    expect(
      buildCsp({
        connectDomains: ["https://api.example.com"],
        frameDomains: ["https://www.youtube.com"],
      }),
    ).toMatch(/connect-src https:\/\/api\.example\.com;.*frame-src https:\/\/www\.youtube\.com/);
  });
  it("refuses a sandbox on the page's own origin", () => {
    expect(() =>
      sandboxUrlFor("http://localhost:5273", undefined, "http://localhost:5273"),
    ).toThrow();
    expect(
      sandboxUrlFor(
        "http://localhost:5274",
        { connectDomains: ["https://a.test"] },
        "http://localhost:5273",
      ),
    ).toBe(
      `http://localhost:5274/sandbox?csp=${encodeURIComponent('{"connectDomains":["https://a.test"]}')}`,
    );
  });
});

function fakeAgent(id: string): AgentConnection & { connected: boolean } {
  return {
    id,
    name: id,
    status: "disconnected",
    detail: "",
    messages: [],
    connected: false,
    on: () => () => {},
    connect() {
      this.connected = true;
    },
    disconnect() {
      this.connected = false;
    },
    send: async () => {},
  };
}

describe("shell", () => {
  const shell = () =>
    createShell(document.createElement("div"), { storageKey: `t${Math.random()}` });

  it("opens a dock panel once, and remembers which were open", () => {
    const s = shell();
    let mounts = 0,
      cleaned = 0;
    s.panels.register({
      id: "notes",
      title: "Notes",
      dock: true,
      mount: ({ body }) => {
        mounts++;
        body.textContent = "hi";
        return () => {
          cleaned++;
        };
      },
    });
    s.start();
    expect(s.panels.list()).toHaveLength(0); // not open by default
    const p = s.panels.open("notes");
    expect(s.panels.open("notes")).toBe(p);
    expect(mounts).toBe(1);
    expect(s.store.scope("panels").get("open", [])).toEqual(["notes"]);
    s.panels.toggle("notes");
    expect(cleaned).toBe(1);
    expect(s.store.scope("panels").get("open", ["x"])).toEqual([]);
    expect(s.dock.querySelectorAll("button")).toHaveLength(1);
  });

  it("gives each plain panel its own instance, and a key finds it again", () => {
    const s = shell();
    s.panels.register({ id: "doc", title: "Doc", mount: () => {} });
    const a = s.panels.open("doc"),
      b = s.panels.open("doc"),
      c = s.panels.open("doc", { key: "doc:1" });
    expect(a).not.toBe(b);
    expect(s.panels.open("doc", { key: "doc:1" })).toBe(c);
    expect(() => s.panels.open("nope")).toThrow();
  });

  it("a panel that fails to mount shows why instead of breaking the desk", () => {
    const s = shell();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    s.panels.register({
      id: "bad",
      title: "Bad",
      mount: () => {
        throw new Error("nope");
      },
    });
    expect(s.panels.open("bad").body.textContent).toContain("nope");
    error.mockRestore();
  });

  it("connects the active agent only, and switches", () => {
    const s = shell();
    const a = fakeAgent("a"),
      b = fakeAgent("b");
    s.agents.register(a);
    s.agents.register(b);
    expect([s.agents.active, a.connected, b.connected]).toEqual([a, true, false]);
    s.agents.activate("b");
    expect([s.agents.active, a.connected, b.connected]).toEqual([b, false, true]);
  });

  it("refuses the same plugin twice", async () => {
    const s = shell();
    await s.use({ id: "p", setup: () => {} });
    await expect(s.use({ id: "p", setup: () => {} })).rejects.toThrow();
  });
});
