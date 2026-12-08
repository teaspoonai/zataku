import { describe, expect, it } from "vitest";
import { CommandRegistry, keyOf, normalizeKeys } from "../src/core/commands";
import { match } from "../src/core/palette";
import { createShell } from "../src/core/shell";

describe("commands", () => {
  it("runs by id, checks required arguments, and refuses what isn't on offer", async () => {
    const r = new CommandRegistry();
    let on = false;
    r.register(
      {
        id: "a.greet",
        title: "Greet",
        input: { type: "object", properties: { name: {} }, required: ["name"] },
        run: (a) => `hi ${a.name}`,
      },
      { id: "a.later", title: "Later", enabled: () => on, run: () => "ran" },
    );
    expect(await r.run("a.greet", { name: "Sam" })).toBe("hi Sam");
    await expect(r.run("a.greet")).rejects.toThrow(/needs "name"/);
    await expect(r.run("a.nope")).rejects.toThrow(/no command/);
    await expect(r.run("a.later")).rejects.toThrow(/isn't available/);
    expect(r.list().map((c) => c.id)).toEqual(["a.greet"]);
    on = true;
    expect(await r.run("a.later")).toBe("ran");
    expect(() => r.register({ id: "a.greet", title: "Again", run: () => {} })).toThrow();
  });

  it("says who ran a command, before and after, failed or not", async () => {
    const r = new CommandRegistry();
    r.register(
      { id: "a.ok", title: "OK", run: () => 1 },
      {
        id: "a.bad",
        title: "Bad",
        run: () => {
          throw new Error("no");
        },
      },
    );
    const seen: string[] = [];
    r.events.on("run", (e) => seen.push(`run ${e.id} ${e.by}`));
    r.events.on("ran", (e) => seen.push(`ran ${e.id} ${e.by} ${e.ok}`));
    await r.run("a.ok");
    await r.run("a.ok", {}, { by: "agent" });
    await expect(r.run("a.bad", {}, { by: "agent" })).rejects.toThrow("no");
    await expect(r.run("a.nope")).rejects.toThrow();
    expect(seen).toEqual([
      "run a.ok user",
      "ran a.ok user true",
      "run a.ok agent",
      "ran a.ok agent true",
      "run a.bad agent",
      "ran a.bad agent false",
    ]);
  });

  it("unregisters", () => {
    const r = new CommandRegistry();
    const off = r.register({ id: "x", title: "X", run: () => {} });
    off();
    expect(r.get("x")).toBeUndefined();
  });

  it("reads keys the same way however they are written", () => {
    expect(normalizeKeys("shift+mod+k")).toBe("Mod+Shift+K");
    expect(normalizeKeys("Escape")).toBe("Escape");
    expect(keyOf(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))).toBe("Mod+K");
    expect(keyOf(new KeyboardEvent("keydown", { key: "K", metaKey: true, shiftKey: true }))).toBe(
      "Mod+Shift+K",
    );
    expect(keyOf(new KeyboardEvent("keydown", { key: "?", shiftKey: true }))).toBe("?"); // shift is part of the character
    expect(keyOf(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }))).toBe("");
  });

  it("a key runs its command, but a plain key typed into a field doesn't", async () => {
    const r = new CommandRegistry();
    const ran: string[] = [];
    r.register(
      {
        id: "chord",
        title: "Chord",
        keys: "Mod+J",
        run: () => {
          ran.push("chord");
        },
      },
      {
        id: "plain",
        title: "Plain",
        keys: "G",
        run: () => {
          ran.push("plain");
        },
      },
    );
    const input = document.createElement("input");
    document.body.append(input);
    const press = (init: KeyboardEventInit, target: EventTarget) => {
      const e = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      Object.defineProperty(e, "target", { value: target });
      return r.handleKey(e);
    };
    expect(press({ key: "g" }, input)).toBe(false);
    expect(press({ key: "g" }, document.body)).toBe(true);
    expect(press({ key: "j", ctrlKey: true }, input)).toBe(true);
    await Promise.resolve();
    expect(ran).toEqual(["plain", "chord"]);
  });
});

describe("palette matching", () => {
  it("matches letters in order and prefers word starts", () => {
    expect(match("xyz", "Settings")).toBe(0);
    expect(match("set", "Settings: show or hide")).toBeGreaterThan(0);
    expect(match("ns", "New session")).toBeGreaterThan(match("ns", "Close a panel since"));
  });
});

describe("panel commands", () => {
  it("every dock panel gets a command, and the agent's commands name what there is", async () => {
    const s = createShell(document.createElement("div"), { storageKey: `t${Math.random()}` });
    s.panels.register({ id: "notes", title: "Notes", dock: true, mount: () => {} });
    await s.commands.run("panel.notes");
    expect(s.panels.get("notes")).toBeDefined();
    expect(await s.commands.run("panels.close", { panel: "notes" })).toBe(
      "The Notes panel is closed.",
    );
    expect(s.panels.get("notes")).toBeUndefined();
    await expect(s.commands.run("panels.open", { panel: "nope" })).rejects.toThrow(
      /there is "notes"/,
    );
    expect(
      s.commands
        .list()
        .filter((c) => c.agent)
        .map((c) => c.id),
    ).toEqual([
      "theme.set",
      "panels.open",
      "panels.close",
      "panels.layout",
      "panels.resize",
      "panels.focus",
      "panels.expand",
      "screen.capture",
    ]);
  });
});
