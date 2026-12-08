// End to end, in the installed Chrome (headless): the example app with the MCP bench against the
// demo server. Start the dev server first (npm run dev), then: npm run e2e [url]
// Checks the whole path an agent's app takes: a tool call with a ui:// resource becomes a card in
// the chat, the app loads through the sandbox origin and gets the tool's input, calls a tool of
// its own server, tells the agent something, and moves to a window of its own and back.
import puppeteer from "puppeteer-core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const url = process.argv[2] ?? "http://localhost:5273/";
const chrome = process.env.CHROME ?? "/usr/bin/google-chrome";
fs.mkdirSync("tests/shots", { recursive: true });

// a stand-in CDN for widgets: a library to load, and data that must not be fetched
const cdn = http.createServer((req, res) => {
  const cors = { "access-control-allow-origin": "*" };
  if (req.url === "/lib.js")
    res
      .writeHead(200, { "content-type": "text/javascript", ...cors })
      .end('window.widgetLib = { greet: () => "hello from the lib" };');
  else if (req.url === "/data.json")
    res.writeHead(200, { "content-type": "application/json", ...cors }).end('"secret"');
  else res.writeHead(404).end();
});
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
const cdnOrigin = `http://127.0.0.1:${cdn.address().port}`;

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: "new",
  // sharing the tab (screenshots) is accepted without a person to click
  args: ["--window-size=1280,800", "--auto-accept-this-tab-capture"],
  defaultViewport: { width: 1280, height: 800 },
});
const page = await browser.newPage();
const problems = [];
// a stateless MCP server answers the client's GET (its offer to listen for server messages) with
// 405, which the client expects and the browser logs anyway
page.on("console", (m) => {
  if (m.type() !== "error") return;
  if (m.text().includes("405") && m.location().url?.endsWith("/mcp")) return;
  // the widget sources check is refused by the sandbox on purpose: the browser says so
  if (m.text().includes(cdnOrigin)) return;
  problems.push(`console: ${m.text()}`);
});
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const until = async (what, fn, ms = 10_000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`,
  );
};
/** the app's own document: the frame inside the sandbox proxy */
const appFrame = () =>
  until("the app's frame", () => {
    const proxy = page.frames().find((f) => f.url().includes("/sandbox"));
    return proxy?.childFrames()[0];
  });
const count = async () => (await (await appFrame()).$eval("#count", (e) => e.textContent)).trim();
/** the app or widget frame (inside the sandbox proxy) that has this element */
const frameWith = (selector) =>
  until(`a frame with ${selector}`, async () => {
    for (const f of page.frames()) {
      if (!f.parentFrame()?.url().includes("/sandbox")) continue;
      if (await f.$(selector).catch(() => null)) return f;
    }
    return null;
  });
const say = async (text) => {
  await page.type(".zt-chat-text", text);
  await page.keyboard.press("Enter");
};

try {
  await page.goto(url, { waitUntil: "load" });
  // the app starts once its plugins are set up, which can be after the page's load (one asks the
  // server which ACP agents there are)
  await until("the app", () => page.evaluate(() => !!window.zataku));
  await page.evaluate(() => window.zataku.agents.activate("mcp-bench"));
  await until("the bench to connect", () =>
    page.evaluate(() => window.zataku.agents.active.status === "connected"),
  );
  check("chat panel is open", !!(await page.$('.zt-panel[data-type="chat"]')));
  check(
    "the bench lists the demo tools",
    await until("the tool list", () =>
      page.$eval(
        ".zt-chat-log",
        (e) => e.textContent.includes("show_counter") && e.textContent.includes("roll_dice"),
      ),
    ),
  );

  // the desk: chat docked on the right, the middle left free for the backdrop
  const rectOf = (type) =>
    page.$eval(`.zt-panel[data-type="${type}"]`, (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });
  const vw = page.viewport().width;
  const chat0 = await rectOf("chat"),
    area0 = await page.evaluate(() => window.zataku.panels.area());
  check(
    "the chat is docked on the right edge",
    Math.abs(chat0.x + chat0.w - vw) < 2 && chat0.h > 700,
    `x ${Math.round(chat0.x)}, w ${Math.round(chat0.w)}`,
  );
  check(
    "the free area is what the docked panels leave",
    Math.abs(area0.x + area0.w - chat0.x) < 6 && area0.w > 300,
    JSON.stringify(area0),
  );
  check(
    "clicks in the free area reach the backdrop",
    await page.evaluate(
      (a) =>
        document.elementFromPoint(a.x + a.w / 2, a.y + a.h / 2)?.classList.contains("zt-backdrop"),
      area0,
    ),
  );

  // a floating panel moves by its title bar (a real pointer)
  await page.evaluate(() => window.zataku.panels.open("settings", { place: "float" }));
  await until("settings", () => page.$('.zt-panel[data-type="settings"]'));
  const tabOf = (title) =>
    page.evaluate((t) => {
      const tab = [...document.querySelectorAll(".zt-desk .dv-tab")].find(
        (e) => e.textContent.trim() === t,
      );
      const head = tab.closest(".dv-tabs-and-actions-container");
      const v = head.querySelector(".dv-void-container").getBoundingClientRect(),
        b = tab.getBoundingClientRect();
      return {
        tab: { x: b.left + b.width / 2, y: b.top + b.height / 2 },
        bar: { x: v.left + v.width / 2, y: v.top + v.height / 2 },
      };
    }, title);
  // a floating group is laid out a frame after its window: grab it once it is
  await until("the floating panel laid out", async () => (await rectOf("settings")).w > 300);
  const s0 = await rectOf("settings"),
    grab = (await tabOf("Settings")).bar;
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + 60, grab.y + 20, { steps: 4 });
  await page.mouse.move(grab.x + 150, grab.y + 60, { steps: 6 });
  await page.mouse.up();
  const s1 = await rectOf("settings");
  check(
    "a floating panel drags by its title bar",
    s1.x - s0.x > 100 && s1.x - s0.x < 160 && s1.y - s0.y > 30 && s1.y - s0.y < 70,
    `moved ${Math.round(s1.x - s0.x)}, ${Math.round(s1.y - s0.y)} px`,
  );
  await page.screenshot({ path: "tests/shots/floating.png" });

  // a docked panel comes off its edge by its tab: dropped in the middle it floats, near a side of the free area it docks there
  const dragTo = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (const [x, y] of [
      [from.x - 20, from.y + 20],
      [(from.x + to.x) / 2, (from.y + to.y) / 2],
      [to.x - 2, to.y - 2],
      [to.x, to.y],
    ]) {
      await page.mouse.move(x, y, { steps: 6 });
      await new Promise((r) => setTimeout(r, 100));
    }
    await page.mouse.up();
  };
  const placeOf = (key) =>
    page.evaluate((k) => window.zataku.panels.get(k).dv.group.api.location.type, key);
  await page.evaluate(() => window.zataku.panels.close("settings"));
  await dragTo((await tabOf("Chat")).tab, { x: 500, y: 400 });
  check(
    "a docked panel's tab dropped in the middle floats it there",
    await until("the chat floating", async () => {
      const r = await rectOf("chat");
      return (await placeOf("chat")) === "floating" && r.x < 500 && r.x + r.w > 500 && r.h < 700;
    }),
  );
  await dragTo((await tabOf("Chat")).tab, { x: 80, y: 400 });
  check(
    "dropped near a side it docks on that edge",
    await until("the chat on the left", async () => {
      const r = await rectOf("chat");
      return (await placeOf("chat")) === "grid" && r.x < 60 && r.h > 700;
    }),
  );
  await dragTo((await tabOf("Chat")).bar, { x: vw - 30, y: 300 });
  check(
    "and its title bar moves it the same way",
    await until("the chat on the right", async () => {
      const r = await rectOf("chat");
      return Math.abs(r.x + r.w - vw) < 2 && Math.abs(r.w - chat0.w) < 2 && r.h > 700;
    }),
  );
  // sizes, by a real pointer: the divider beside a docked panel, and a floating panel's edge
  const pull = async (x, y, dx, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 5 });
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  };
  await pull(chat0.x - 3, 400, -80, 0); // a few pixels off the line still takes it
  check(
    "a docked panel resizes by its divider",
    await until("a wider chat", async () => Math.abs((await rectOf("chat")).w - chat0.w - 80) < 8),
  );
  await pull((await rectOf("chat")).x, 400, (await rectOf("chat")).w - chat0.w, 0);
  await until("the chat as it was", async () => Math.abs((await rectOf("chat")).w - chat0.w) < 3);
  await page.evaluate(() => window.zataku.panels.open("settings", { place: "float" }));
  await until("settings floating", () => page.$('.zt-panel[data-type="settings"]'));
  const f0 = await until("settings laid out", async () => {
    const r = await rectOf("settings");
    return r.w > 300 ? r : null;
  });
  await pull(f0.x + f0.w + 4, f0.y + 200, 70, 0);
  const f1 = await rectOf("settings");
  check(
    "a floating panel resizes by its edge, and stays put",
    Math.abs(f1.x - f0.x) < 2 && Math.abs(f1.w - f0.w - 70) < 8,
    `x ${Math.round(f0.x)} -> ${Math.round(f1.x)}, w ${Math.round(f0.w)} -> ${Math.round(f1.w)}`,
  );
  await pull(f1.x + f1.w + 4, f1.y + f1.h + 4, -60, 50);
  const f2 = await rectOf("settings");
  check(
    "and by its corner",
    Math.abs(f2.x - f0.x) < 2 && f2.w < f1.w - 40 && f2.h > f1.h + 30,
    `${Math.round(f1.w)}x${Math.round(f1.h)} -> ${Math.round(f2.w)}x${Math.round(f2.h)}`,
  );

  // docking it takes room from the free area, not from the chat; and they keep their sizes when the window changes
  await page.evaluate(() =>
    window.zataku.commands.run("panels.open", { panel: "settings", place: "left" }),
  );
  const s2 = await until("settings docked", async () => {
    const r = await rectOf("settings");
    return r.h > 700 ? r : null;
  });
  const chat1 = await rectOf("chat"),
    area1 = await page.evaluate(() => window.zataku.panels.area());
  check(
    "a command docks a panel on an edge",
    s2.x < 60 && Math.abs(s2.w - 360) < 3,
    `x ${Math.round(s2.x)}, w ${Math.round(s2.w)}`,
  );
  check(
    "the panel beside it keeps its size",
    Math.abs(chat1.w - chat0.w) < 2 && Math.abs(area1.w - (area0.w - s2.w)) < 8,
    `chat ${Math.round(chat1.w)}, free ${Math.round(area1.w)}`,
  );
  await page.setViewport({ width: 1500, height: 860 });
  const wide = await until("the wider desk", async () => {
    const a = await page.evaluate(() => window.zataku.panels.area());
    return a.w > area1.w + 100 ? a : null;
  });
  const chat2 = await rectOf("chat"),
    s3 = await rectOf("settings");
  check(
    "a bigger window goes to the free area",
    Math.abs(chat2.w - chat0.w) < 2 &&
      Math.abs(s3.w - s2.w) < 2 &&
      Math.abs(wide.w - area1.w - 220) < 8,
    `chat ${Math.round(chat2.w)}, settings ${Math.round(s3.w)}, free ${Math.round(wide.w)}`,
  );
  await page.setViewport({ width: vw, height: 800 });
  await until(
    "the desk as it was",
    async () => Math.abs((await page.evaluate(() => window.zataku.panels.area())).w - area1.w) < 8,
  );
  await page.screenshot({ path: "tests/shots/docked.png" });

  // two panels docked on opposite sides, opened back to back (as at startup): neither is squeezed.
  // Dockview makes room for the second by shrinking the first, and reports the layout only after.
  const together = async () =>
    page.evaluate(() => {
      const w = (k) => Math.round(window.zataku.panels.get(k).el.getBoundingClientRect().width);
      return { chat: w("chat"), settings: w("settings") };
    });
  await page.evaluate(() => {
    const z = window.zataku.panels;
    z.close("settings");
    z.close("chat");
    z.open("chat");
    z.open("settings", { place: "left" });
  });
  const t0 = await together();
  await new Promise((r) => setTimeout(r, 400)); // after Dockview's own layout pass too
  const t1 = await together();
  check(
    "panels docked on both sides at once keep their sizes",
    [t0, t1].every((t) => Math.abs(t.chat - chat0.w) < 3 && Math.abs(t.settings - 360) < 3),
    `${JSON.stringify(t0)} then ${JSON.stringify(t1)}`,
  );

  // the shell's field style is for text fields: a slider or checkbox keeps the browser's own look
  check(
    "sliders and checkboxes aren't styled as text fields",
    await page.evaluate(() => {
      const holder = document.createElement("div");
      window.zataku.panels.get("settings").body.append(holder);
      const range = Object.assign(document.createElement("input"), { type: "range" });
      const box = Object.assign(document.createElement("input"), { type: "checkbox" });
      const text = document.createElement("input");
      holder.append(range, box, text);
      const pad = (e) => getComputedStyle(e).paddingLeft;
      const ok = pad(range) !== pad(text) && pad(box) !== pad(text) && pad(text) === "9px";
      holder.replaceWith();
      return ok;
    }),
  );

  await say('show_counter {"start": 3}');
  await until("the app card", () => page.$(".zt-app-card iframe"));
  check(
    "the app loads through another origin",
    new URL(
      (
        await until("sandbox frame", () => page.frames().find((f) => f.url().includes("/sandbox")))
      ).url(),
    ).origin !== new URL(url).origin,
  );
  check(
    "the app gets the tool's input",
    await until("count 3", async () => (await count()) === "3"),
    "count 3",
  );

  await (await appFrame()).click("#plus");
  check(
    "the app calls its server's tool",
    await until("count 4", async () => (await count()) === "4"),
    "count 4",
  );

  await (await appFrame()).click("#tell");
  check(
    "the app's context reaches the conversation",
    await until("the note", () =>
      page.$$eval(".zt-msg.zt-note", (els) =>
        els.some((e) => e.textContent.includes("The counter is at 4")),
      ),
    ),
  );

  const refused = await page.evaluate(async () => {
    const agent = window.zataku.agents.active;
    try {
      await agent.send('increment {"count": 1}');
    } catch {
      /* shown in the log */
    }
    return agent.messages.at(-1).error ?? "";
  });
  check("an app-only tool is kept from the model's side", /app only/.test(refused), refused);

  await (await appFrame()).click("#mode");
  await until("the app's own panel", () => page.$('.zt-panel[data-type="app"] iframe'));
  check(
    "the app moves to its own window when it asks",
    await until("pip", async () =>
      (await (await appFrame()).$eval("#where", (e) => e.textContent)).includes("pip"),
    ),
  );
  check("and keeps running across the move", (await count()) === "4", `count ${await count()}`);
  check(
    "its card says where it went",
    await page.$eval(".zt-app-card", (e) => e.classList.contains("zt-away")),
  );
  await page.screenshot({ path: "tests/shots/app-window.png" });

  // the app's panel around the desk: the frame is never reloaded
  const appPanel = (fn) => page.evaluate(fn);
  const frameCount = () => page.frames().length;
  const frames0 = frameCount(),
    appRect0 = await rectOf("app");
  await appPanel(() =>
    window.zataku.panels
      .list()
      .find((p) => p.type.id === "app")
      .place("left"),
  );
  await until("the app docked", async () => (await rectOf("app")).x < 60);
  check(
    "the app keeps running when its panel is docked",
    (await count()) === "4" && frameCount() === frames0,
    `count ${await count()}`,
  );
  await appPanel(() =>
    window.zataku.panels
      .list()
      .find((p) => p.type.id === "app")
      .setMode("fullscreen"),
  );
  await until("the app filling the desk", async () => (await rectOf("app")).w > vw - 80);
  check(
    "and when it fills the desk",
    (await count()) === "4" &&
      (await (await appFrame()).$eval("#where", (e) => e.textContent)).includes("fullscreen"),
  );
  await appPanel(() =>
    window.zataku.panels
      .list()
      .find((p) => p.type.id === "app")
      .setMode("window"),
  );
  await until("the app docked again", async () => {
    const r = await rectOf("app");
    return r.x < 60 && r.w < 600;
  });
  await appPanel(() =>
    window.zataku.panels
      .list()
      .find((p) => p.type.id === "app")
      .place("center"),
  );
  await until("the app floating", async () => (await rectOf("app")).h < 600);
  check(
    "and floating again",
    await until(
      "the same app, floating",
      async () =>
        (await count()) === "4" &&
        frameCount() === frames0 &&
        Math.abs((await rectOf("app")).w - appRect0.w) < 4,
    ),
  );
  await page.screenshot({ path: "tests/shots/app-window.png" });
  // its tab's own close button
  const closeAt = await page.evaluate(() => {
    const b = [...document.querySelectorAll(".zt-desk .dv-tab")]
      .find((e) => e.textContent.trim() === "Counter")
      .querySelector(".dv-default-tab-action")
      .getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  await page.mouse.click(closeAt.x, closeAt.y);
  await until("the panel to close", async () => !(await page.$('.zt-panel[data-type="app"]')));
  check(
    "closing the window puts it back in the chat",
    await until(
      "inline",
      async () =>
        (await page.$(".zt-app-card:not(.zt-away) iframe")) &&
        (await (await appFrame()).$eval("#where", (e) => e.textContent)).includes("inline"),
    ),
  );

  await say('roll_dice {"dice": 2}');
  check(
    "a plain tool answers in text",
    await until("the roll", () =>
      page.$eval(".zt-chat-log", (e) => /Rolled \d, \d\./.test(e.textContent)),
    ),
  );

  // commands: the palette, and the same commands as the agent's tools (through the bridge)
  await page.evaluate(() => window.zataku.panels.close("settings"));
  await page.keyboard.down("Control");
  await page.keyboard.press("k");
  await page.keyboard.up("Control");
  await until("the palette", () => page.$(".zt-palette-veil:not([hidden])"));
  await page.keyboard.type("sett");
  check(
    "the palette finds a command by a few letters",
    (
      await page.$eval(
        '.zt-palette-row[aria-selected="true"] .zt-palette-title',
        (e) => e.textContent,
      )
    ).startsWith("Settings"),
  );
  await page.keyboard.press("Enter");
  check(
    "and runs it",
    !!(await until("the settings panel", () => page.$('.zt-panel[data-type="settings"]'))) &&
      !!(await page.$(".zt-palette-veil[hidden]")),
  );
  check(
    "the bench sees the app's commands as tools",
    await until("the bridge's tools", () =>
      page.evaluate(async () => {
        await window.zataku.agents.active.send("/tools");
        return window.zataku.agents.active.messages.at(-1).text.includes("run_command");
      }),
    ),
  );
  await say('run_command {"id": "panels.close", "args": {"panel": "settings"}}');
  check(
    "an agent's tool call runs a command in the page",
    await until(
      "settings to close",
      async () => !(await page.$('.zt-panel[data-type="settings"]')),
    ),
  );
  check(
    "and gets the command's answer",
    await until("the answer", () =>
      page.$eval(".zt-chat-log", (e) => e.textContent.includes("The Settings panel is closed.")),
    ),
  );
  await say('run_command {"id": "chat.focus"}');
  check(
    "a command not marked for the agent is refused",
    await until("the refusal", () =>
      page.$eval(".zt-chat-log", (e) => e.textContent.includes('No command "chat.focus"')),
    ),
  );

  // the panel commands an agent has: read the layout, resize, bring to front, expand
  const run = (id, args = {}) =>
    page.evaluate((id, args) => window.zataku.commands.run(id, args, { by: "agent" }), id, args);
  await page.evaluate(() => window.zataku.panels.open("settings", { place: "left" }));
  const layout0 = await run("panels.layout");
  const where = (l, key) => l.panels.find((p) => p.panel === key);
  check(
    "panels.layout says where each panel is",
    where(layout0, "chat")?.place === "right" &&
      where(layout0, "settings")?.place === "left" &&
      Math.abs(where(layout0, "chat").width - chat0.w) < 3 &&
      layout0.free.width > 200,
    JSON.stringify(layout0),
  );
  await page.keyboard.down("Control");
  await page.keyboard.press("k");
  await page.keyboard.up("Control");
  await until("the palette", () => page.$(".zt-palette-veil:not([hidden])"));
  await page.keyboard.type("layout");
  const offered = await page.$$eval(".zt-palette-title", (els) => els.map((e) => e.textContent));
  await page.keyboard.press("Escape");
  check(
    "it is for the agent, not the palette",
    offered.includes("Reset the layout") && !offered.includes("Describe the layout"),
    offered.join(", "),
  );
  await run("panels.resize", { panel: "chat", width: 520 });
  const resized = await run("panels.layout");
  check(
    "panels.resize makes a docked panel wider, and its neighbour keeps its size",
    Math.abs(where(resized, "chat").width - 520) < 3 &&
      Math.abs(where(resized, "settings").width - where(layout0, "settings").width) < 3,
    `chat ${where(resized, "chat").width}, settings ${where(resized, "settings").width}`,
  );
  await run("panels.resize", { panel: "chat", width: chat0.w });
  await run("panels.open", { panel: "settings", place: "float" });
  await run("panels.resize", { panel: "settings", width: 430, height: 330 });
  const floated = where(await run("panels.layout"), "settings");
  check(
    "and a floating one, both ways",
    floated.place === "float" &&
      Math.abs(floated.width - 430) < 3 &&
      Math.abs(floated.height - 330) < 3,
    JSON.stringify(floated),
  );
  await run("panels.expand", { panel: "settings" });
  const expanded = where(await run("panels.layout"), "settings");
  await run("panels.expand", { panel: "settings", expanded: false });
  const restored = where(await run("panels.layout"), "settings");
  check(
    "panels.expand fills the screen and puts it back",
    expanded.expanded === true &&
      Math.abs(expanded.width - layout0.desk.width) < 3 &&
      !restored.expanded &&
      Math.abs(restored.width - 430) < 3,
    `${JSON.stringify(expanded)} then ${JSON.stringify(restored)}`,
  );
  await run("panels.focus", { panel: "chat" });
  check(
    "panels.focus brings one to the front",
    where(await run("panels.layout"), "chat").front === true,
  );
  check(
    "a panel that isn't open is named as such",
    await run("panels.focus", { panel: "nope" }).then(
      () => false,
      (e) => /no open panel "nope"/.test(e.message),
    ),
  );
  await page.evaluate(() => window.zataku.panels.close("settings"));

  // widgets: a page the agent writes, shown in the app sandbox with the app's look
  const shown = await run("widgets.show", {
    title: "Forecast",
    html: '<h2>Austin</h2><p id="wtext">60°F, showers</p><button id="wask" onclick="zataku.send(\'more detail please\')">More</button>',
    width: 340,
    height: 240,
  });
  let wf = await frameWith("#wtext");
  check(
    "widgets.show puts the agent's page on the desk, in the sandbox",
    /id "forecast"/.test(shown) &&
      (await wf.$eval("#wtext", (e) => e.textContent)) === "60°F, showers" &&
      new URL(wf.parentFrame().url()).origin !== new URL(url).origin,
    shown,
  );
  const surface = await page.evaluate(
    () => window.zataku.themes.appStyles().variables["--color-background-primary"],
  );
  const widgetBg = await wf.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const rgbOf = (hex) =>
    `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
  check("with the app's look", widgetBg === rgbOf(surface), `${widgetBg} vs ${surface}`);
  // what the agent writes arrives exactly: "+" stays "+" (base64, a+b in a script)
  const exact = "1+1 a+b QUJD+/w== %2B &amp;";
  // through the bridge, as an agent's tool call: MCP, then the page's event stream
  await page.evaluate(
    (call) => window.zataku.agents.active.send(`run_command ${JSON.stringify(call)}`),
    {
      id: "widgets.show",
      args: {
        id: "exact",
        title: "Exact",
        html: `<p id="exact">${exact}</p><script>document.getElementById("exact").dataset.sum = String(1+1);</script>`,
      },
    },
  );
  const ef = await frameWith("#exact");
  check(
    "a widget's HTML arrives exactly as written",
    (await ef.$eval("#exact", (e) => [e.textContent, e.dataset.sum].join("|"))) ===
      "1+1 a+b QUJD+/w== %2B &|2",
    await ef.$eval("#exact", (e) => e.textContent),
  );
  await run("widgets.close", { id: "exact" });

  // where widgets may load from: the user's list in Settings; fetching stays shut
  await run("widgets.show", {
    id: "lib",
    title: "Lib",
    html: `<p id="lib">…</p><p id="got">…</p><script src="${cdnOrigin}/lib.js"></script><script>
      document.getElementById("lib").textContent = window.widgetLib ? widgetLib.greet() : "not loaded";
      fetch("${cdnOrigin}/data.json").then((r) => r.text()).then(
        (t) => (document.getElementById("got").textContent = "fetched " + t),
        () => (document.getElementById("got").textContent = "fetch refused"),
      );
    </script>`,
  });
  const libText = async (want) => {
    let last;
    await until(`the widget to say ${want}`, async () => {
      const f = await frameWith("#lib");
      last = await f.$eval(
        "#lib",
        (e) => e.textContent + " / " + document.getElementById("got").textContent,
      );
      return last === want;
    }).catch(() => undefined);
    return last;
  };
  let lib = await libText("not loaded / fetch refused");
  check(
    "a widget loads nothing from the network unless the user allows it",
    lib === "not loaded / fetch refused",
    lib,
  );
  await page.evaluate(() => window.zataku.panels.open("settings", { place: "left" }));
  const sourcesBox = await until("the widgets settings", () =>
    page.$('textarea[aria-label="Where widgets may load from, one per line"]'),
  );
  const saveSources = (text) =>
    page.evaluate((text) => {
      const box = document.querySelector(
        'textarea[aria-label="Where widgets may load from, one per line"]',
      );
      box.value = text;
      box.form.requestSubmit();
    }, text);
  await saveSources("ftp://nope.example\nhttps://cdn.example/path");
  check(
    "a source that isn't an origin is refused, and said so",
    await page.evaluate(() =>
      /Not an origin a widget can load from: ftp:\/\/nope.example, https:\/\/cdn.example\/path/.test(
        document.querySelector('[data-settings="widgets"] .zt-error').textContent,
      ),
    ),
  );
  await saveSources(cdnOrigin);
  lib = await libText("hello from the lib / fetch refused");
  check(
    "an allowed source: the widget loads its library from there, and still can't fetch",
    lib === "hello from the lib / fetch refused",
    lib,
  );
  check(
    "the agent is told where widgets may load from",
    (
      await page.evaluate(() =>
        window.zataku.commands
          .list()
          .find((c) => c.id === "widgets.show")
          .description(),
      )
    ).includes(cdnOrigin) && (await run("widgets.sources")).includes(cdnOrigin),
  );
  await saveSources("");
  await run("widgets.close", { id: "lib" });
  await page.evaluate(() => window.zataku.panels.close("settings"));
  void sourcesBox;
  const forecast = where(await run("panels.layout"), "widget:forecast");
  check(
    "at the size it was given",
    forecast?.type === "widget" && Math.abs(forecast.width - 340) < 3,
    JSON.stringify(forecast),
  );
  await run("widgets.show", {
    id: "forecast",
    title: "Forecast",
    html: '<p id="wtext">updated</p>',
  });
  check(
    "the same id replaces it in place",
    (await until("the new content", async () => {
      const f = await frameWith("#wtext");
      return (await f.$eval("#wtext", (e) => e.textContent)) === "updated";
    })) &&
      (await page.evaluate(
        () => window.zataku.panels.list().filter((p) => p.type.id === "widget").length,
      )) === 1,
  );
  await run("panels.open", { panel: "widget:forecast", place: "left" });
  check(
    "panels.open moves a panel that isn't a dock panel",
    where(await run("panels.layout"), "widget:forecast")?.place === "left",
  );
  await run("panels.open", { panel: "widget:forecast", place: "float" });
  await run("widgets.show", {
    id: "forecast",
    title: "Forecast",
    html: '<button id="wask" onclick="zataku.send(\'more detail please\')">More</button>',
  });
  wf = await frameWith("#wask");
  await wf.click("#wask");
  check(
    "a widget's script can send the agent a message",
    await until("the message", () =>
      page.evaluate(() =>
        window.zataku.agents.active.messages.some(
          (m) => m.role === "user" && m.text === "more detail please",
        ),
      ),
    ),
  );

  // screenshots: the user says if the agent may; the panel's own picture, the page drawn again,
  // or the shared tab
  /** the colour at (fx, fy) of a picture, as fractions of its size */
  const colourAt = (data, fx = 0.5, fy = 0.5) =>
    page.evaluate(
      async (data, fx, fy) => {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${data}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return [
          ...g.getImageData(Math.floor(img.width * fx), Math.floor(img.height * fy), 1, 1).data,
        ].slice(0, 3);
      },
      data,
      fx,
      fy,
    );
  const greenish = ([r, g, b]) => g > 150 && r < 90 && b < 90;
  const tryRun = (id, args) =>
    run(id, args).then(
      (r) => r,
      (e) => ({ error: e.message }),
    );
  const answerAsk = (label) =>
    until(`the question (${label})`, () =>
      page.evaluate((label) => {
        const b = [...document.querySelectorAll(".zt-host-asks button")].find(
          (x) => x.textContent === label,
        );
        b?.click();
        return !!b;
      }, label),
    );
  let asked = tryRun("screen.capture", { target: "chat" });
  await answerAsk("Don't allow");
  check(
    "screen.capture asks the user first, and a no is a no",
    /didn't let you see/.test((await asked).error ?? ""),
    JSON.stringify(await asked).slice(0, 120),
  );
  asked = tryRun("screen.capture", { target: "chat" });
  await answerAsk("Allow");
  const chatShot = await asked;
  check(
    "allowed, it gives the agent a picture of the panel",
    chatShot.type === "image" &&
      chatShot.mimeType === "image/jpeg" &&
      /Chat panel, 400×800, drawn from the page/.test(chatShot.text),
    chatShot.text,
  );
  await run("widgets.show", {
    id: "green",
    title: "Green",
    html: '<div style="position:fixed;inset:0;background:#00c000"></div>',
  });
  await frameWith("div");
  await page.evaluate(() => window.zataku.screen.setPolicy("allow"));
  const blankShot = await run("screen.capture", { target: "widget:green" });
  check(
    "a widget drawn from the page is blank, and the agent is told why",
    !greenish(await colourAt(blankShot.data)) && /show blank/.test(blankShot.text),
    blankShot.text,
  );
  await page.evaluate(() => window.zataku.screen.setPolicy("ask"));
  asked = tryRun("screen.capture", { target: "widget:green" });
  await answerAsk("Allow, and share the tab");
  const tabShot = await asked;
  check(
    "shared, the tab shows what is in frames too",
    /from the shared tab/.test(tabShot.text ?? "") && greenish(await colourAt(tabShot.data)),
    `${tabShot.text} ${JSON.stringify(await colourAt(tabShot.data))}`,
  );
  await page.evaluate(() => window.zataku.screen.stopSharing());
  await run("widgets.close", { id: "green" });
  await page.evaluate(() => {
    window.zataku.screen.setPolicy("allow");
    window.__offBackdrop = window.zataku.screen.setBackdrop(async () => {
      const c = document.createElement("canvas");
      c.width = 320;
      c.height = 200;
      const g = c.getContext("2d");
      g.fillStyle = "#00c000";
      g.fillRect(0, 0, 320, 200);
      return c;
    });
  });
  const backShot = await run("screen.capture", { target: "backdrop" });
  check(
    "a backdrop gives its own picture",
    /320×200/.test(backShot.text) &&
      greenish(await colourAt(backShot.data)) &&
      /as it draws itself/.test(backShot.text),
    `${backShot.text} ${JSON.stringify(await colourAt(backShot.data))}`,
  );
  await page.evaluate(() => window.__offBackdrop());
  await say('run_command {"id": "screen.capture", "args": {"target": "app"}}');
  check(
    "through the bridge it is an MCP image, and the chat shows it",
    await until("the picture", () =>
      page.$eval(
        ".zt-chat-log",
        (e) => !!e.querySelector('.zt-msg-images img[src^="data:image/jpeg;base64,"]'),
      ),
    ),
  );
  await page.evaluate(() => window.zataku.screen.setPolicy("never"));
  check(
    "never: the agent isn't offered it",
    /isn't available/.test((await tryRun("screen.capture", {})).error ?? ""),
  );
  await page.evaluate(() => window.zataku.screen.setPolicy("allow"));

  // themes: the agent changes it, a running app follows, a VS Code theme file loads and is remembered
  await say('show_counter {"start": 1}');
  const themed = async () => {
    const fs = page
      .frames()
      .filter((f) => f.url() === "about:srcdoc" || f.parentFrame()?.url().includes("/sandbox"));
    for (const f of fs.reverse()) {
      const v = await f
        .evaluate(() =>
          document.documentElement.style.getPropertyValue("--color-background-primary"),
        )
        .catch(() => "");
      if (v) return v;
    }
    return "";
  };
  await until("the new app's look", themed);
  await say('run_command {"id": "theme.set", "args": {"theme": "Dracula"}}');
  check(
    "the agent changes the theme",
    await until("dracula", () =>
      page.evaluate(
        () =>
          getComputedStyle(document.querySelector(".zt-root"))
            .getPropertyValue("--zt-surface")
            .trim() === "#21222c" && document.querySelector(".zt-root").dataset.scheme === "dark",
      ),
    ),
  );
  check(
    "the panels are drawn from it",
    (await page.$eval(
      '.zt-panel[data-type="chat"]',
      (e) => getComputedStyle(e).backgroundColor,
    )) === "rgb(33, 34, 44)",
  );
  check(
    "a running app gets the theme as style variables",
    await until("the app's colours", async () => (await themed()) === "#21222c").catch(() => false),
    JSON.stringify(
      await Promise.all(
        page
          .frames()
          .map(
            async (f) =>
              f.url().slice(0, 40) +
              " => " +
              (await f
                .evaluate(() =>
                  document.documentElement.style.getPropertyValue("--color-background-primary"),
                )
                .catch(() => "?")),
          ),
      ),
    ),
  );
  await page.evaluate(() => window.zataku.panels.open("settings", { place: "float" }));
  const input = await until("the theme file field", () =>
    page.$('.zt-appearance input[type="file"]'),
  );
  await input.uploadFile("tests/fixtures/ember-color-theme.json");
  check(
    "a VS Code theme file loads and is put to use",
    await until("ember", () =>
      page.evaluate(
        () =>
          window.zataku.themes.selected === "ember-test" &&
          getComputedStyle(document.querySelector(".zt-root"))
            .getPropertyValue("--zt-accent")
            .trim() === "#f97316",
      ),
    ),
    await page.evaluate(() => JSON.stringify(window.zataku.themes.current.colors)),
  );
  check(
    "and is in the picker",
    await page.$eval(
      ".zt-theme-select",
      (e) => e.value === "ember-test" && [...e.options].some((o) => o.textContent === "Dracula"),
    ),
  );
  await page.screenshot({ path: "tests/shots/theme.png" });
  await page.evaluate(() => window.zataku.panels.close("settings"));

  // the OpenClaw plugin, against the stand-in gateway (ZATAKU_MOCK_GATEWAY on the dev server)
  if (process.env.ZATAKU_MOCK_GATEWAY) {
    const gw = `ws://127.0.0.1:${process.env.ZATAKU_MOCK_GATEWAY}`;
    await page.evaluate((gw) => {
      window.zataku.storeFor("openclaw").set("url", gw);
      window.zataku.agents.activate("openclaw");
    }, gw);
    check(
      "openclaw: connects (device handshake)",
      await until("connected", () =>
        page.evaluate(() => window.zataku.agents.active.status === "connected"),
      ),
    );
    await say("hello");
    check(
      "openclaw: a reply streams in",
      await until("the reply", () =>
        page.$$eval(".zt-msg.zt-assistant", (els) =>
          els.some((e) => e.textContent.includes("Hello from the mock gateway.")),
        ),
      ),
    );
    check(
      "openclaw: the session is named",
      await until("session title", () =>
        page.$eval(".zt-chat-session", (e) => !e.hidden && e.textContent.includes("Main session")),
      ),
    );
    await say("show the app");
    await until(
      "the gateway's app card",
      () =>
        page.$(".zt-msg:last-child") &&
        page.$$eval(".zt-app-card", (cards) => !!cards.at(-1)?.querySelector("iframe")),
    );
    const gwFrame = () =>
      until(
        "the gateway app's frame",
        () =>
          page
            .frames()
            .find((f) => f.url().includes("/mcp-app-sandbox"))
            ?.childFrames()[0],
      );
    check(
      "openclaw: an app view from a tool result gets its result",
      await until(
        "greeting",
        async () =>
          (await (await gwFrame()).$eval("#out", (e) => e.textContent)) === "hi from the tool",
      ),
    );
    await (await gwFrame()).click("#call");
    check(
      "openclaw: the app's tool call goes through the gateway",
      await until(
        "pong",
        async () => (await (await gwFrame()).$eval("#out", (e) => e.textContent)) === "pong",
      ),
    );
    check(
      "openclaw: the reply sits under its app",
      await page.$eval(".zt-chat-log", (e) => {
        const t = [...e.children].map((c) =>
          c.classList.contains("zt-has-app") ? "app" : c.textContent.trim(),
        );
        return t.indexOf("app") >= 0 && t.indexOf("app") < t.indexOf("Here it is.");
      }),
    );
    await page.screenshot({ path: "tests/shots/openclaw.png" });
    await page.evaluate(() => window.zataku.agents.activate("mcp-bench"));
  }

  // an ACP agent, started by the dev server's relay (ZATAKU_MOCK_ACP: the stand-in agent)
  const acp = !!process.env.ZATAKU_MOCK_ACP;
  const logText = () => page.$eval(".zt-chat-log", (e) => e.textContent);
  if (acp) {
    await page.evaluate(() => window.zataku.agents.activate("acp:mock"));
    check(
      "acp: the relay starts the agent and it connects",
      await until("connected", () =>
        page.evaluate(() => window.zataku.agents.active.status === "connected"),
      ),
      await page.evaluate(() => window.zataku.agents.active.detail),
    );
    await say("hello");
    check(
      "acp: a reply streams in, its thinking folded apart",
      await until(
        "the reply",
        async () =>
          (await logText()).includes("Hello from the mock agent.") &&
          (await page.$$eval(
            ".zt-msg.zt-thought",
            (els) => els.length === 1 && els[0].textContent.includes("Thinking about it"),
          )),
      ),
    );
    await say("plan");
    check(
      "acp: a plan and a tool call show, and finish",
      await until("the plan done", () =>
        page.evaluate(() => {
          const steps = [...document.querySelectorAll(".zt-msg.zt-plan li")];
          const tool = document.querySelector('.zt-msg.zt-tool[data-status="done"]');
          return (
            steps.length === 2 &&
            steps.every((li) => li.dataset.status === "done") &&
            tool?.textContent.includes("Read notes.md") &&
            document.querySelector(".zt-chat-log").textContent.includes("Done.")
          );
        }),
      ),
    );
    await page.click('.zt-msg.zt-tool[data-status="done"] summary');
    check(
      "acp: a tool call opens to what it did",
      await page.$eval('.zt-msg.zt-tool[data-status="done"]', (e) =>
        e.querySelector("details[open] .zt-tool-output")?.textContent.includes("the notes say hi"),
      ),
    );
    await page.screenshot({ path: "tests/shots/acp.png" });
    await say("ask");
    await until("the question", () => page.$(".zt-msg.zt-ask button.zt-primary"));
    await page.click(".zt-msg.zt-ask button.zt-primary");
    check(
      "acp: the agent asks before it acts, and gets the answer",
      await until("the answer", async () => (await logText()).includes("You chose: yes")),
    );
    await say("slow");
    await until("ticks", async () => (await logText()).includes("tick"));
    await page.click(".zt-chat-input button:not(.zt-primary):not([hidden])");
    check(
      "acp: Stop ends the turn",
      await until("the turn to stop", () =>
        page.evaluate(() => !window.zataku.agents.active.messages.some((m) => m.streaming)),
      ),
    );
    // what the user does with the panels, the agent hears with its next prompt
    await page.evaluate(() => window.zataku.panels.open("settings", { place: "left" }));
    await until("the desk note", async () => (await logText()).includes("opened the Settings"));
    await say("context");
    check(
      "acp: desk notes reach the agent with the next prompt",
      await until("the context", async () =>
        (await logText()).includes(
          "Context: (From the app, not typed by the user: The user opened the Settings panel (docked on the left).)",
        ),
      ),
    );
    // the app's commands, as the MCP server the agent was given
    await page.evaluate(() => window.zataku.panels.close("settings"));
    await new Promise((r) => setTimeout(r, 1700)); // that note is told, and out of the way
    const notesBefore = await page.$$eval(".zt-msg.zt-note", (els) => els.length);
    await say("open settings");
    check(
      "acp: the agent works the panels through the app's commands",
      await until(
        "settings open",
        async () =>
          (await logText()).includes("The app said: The Settings panel is open (left).") &&
          (await page.evaluate(
            () =>
              window.zataku.panels.layout().panels.find((p) => p.panel === "settings")?.place ===
              "left",
          )),
      ),
    );
    await new Promise((r) => setTimeout(r, 1700));
    check(
      "and what it did itself isn't told back to it",
      (await page.$$eval(".zt-msg.zt-note", (els) => els.length)) === notesBefore,
    );
    await say("take a screenshot");
    check(
      "acp: a picture reaches the agent, and shows on its tool call",
      await until(
        "the picture",
        async () =>
          /I saw a image\/jpeg of \d+ characters: A picture of the Chat panel/.test(
            await logText(),
          ) && !!(await page.$('.zt-msg.zt-tool .zt-msg-images img[src^="data:image/jpeg"]')),
      ),
    );
    await say("make a widget");
    check(
      "acp: the agent makes a widget",
      !!(await until("the widget", async () => {
        const f = await frameWith("#mockw");
        return (await f.$eval("#mockw", (e) => e.textContent)) === "made by the mock agent";
      })),
    );
    await page.evaluate(() => window.zataku.panels.close("widget:mock"));
    // an agent that takes MCP servers only as commands gets the app's commands all the same
    await page.evaluate(() => window.zataku.agents.activate("acp:mock-stdio"));
    await until("the stdio agent", () =>
      page.evaluate(() => window.zataku.agents.active.status === "connected"),
    );
    await page.evaluate(() => window.zataku.panels.close("settings"));
    await say("open settings");
    check(
      "acp: an agent without HTTP MCP works the panels through the bridge on stdio",
      await until(
        "settings open",
        async () =>
          (await logText()).includes("The app said: The Settings panel is open (left).") &&
          (await page.evaluate(() => !!window.zataku.panels.get("settings"))),
      ),
    );
    await page.evaluate(() => window.zataku.agents.activate("acp:mock"));
    await until("the mock agent again", () =>
      page.evaluate(() => window.zataku.agents.active.status === "connected"),
    );
    await say("layout");
    check(
      "acp: it can read the layout",
      await until("the layout", async () => /Layout: \{"desk"/.test(await logText())),
    );
    // the folder it works in, picked in Settings: the relay checks it, and the session is there
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "zataku-work-"));
    const pickFolder = (dir) =>
      page.evaluate((dir) => {
        const input = document.querySelector('input[aria-label="The folder Mock agent works in"]');
        input.value = dir;
        input.form.requestSubmit();
      }, dir);
    await page.evaluate(() => window.zataku.panels.open("settings", { place: "left" }));
    await until("the folder field", () =>
      page.$('input[aria-label="The folder Mock agent works in"]'),
    );
    await pickFolder(workDir);
    await until("connected again", () =>
      page.evaluate(
        () =>
          window.zataku.agents.active.status === "connected" &&
          !window.zataku.agents.active.messages.length,
      ),
    );
    await say("where are you");
    check(
      "acp: the user picks the folder it works in",
      await until("the answer", async () => (await logText()).includes(`I work in ${workDir}`)),
    );
    await pickFolder("/nope/zataku");
    check(
      "acp: a folder that isn't there is refused, and said so",
      await until("the refusal", () =>
        page.evaluate(
          () =>
            window.zataku.agents.active.status === "error" &&
            window.zataku.agents.active.detail.includes("no folder /nope/zataku"),
        ),
      ),
      await page.evaluate(() => window.zataku.agents.active.detail),
    );
    await pickFolder("");
    check(
      "acp: back in its own folder, its session there comes back",
      await until(
        "the first session",
        async () =>
          (await page.evaluate(() => window.zataku.agents.active.status === "connected")) &&
          (await logText()).includes("Hello from the mock agent."),
      ),
    );
  }

  await page.evaluate(() => window.zataku.panels.open("settings", { place: "left" }));
  const widgetBefore = where(await run("panels.layout"), "widget:forecast");
  await new Promise((r) => setTimeout(r, 700)); // the layout is saved a moment after it settles
  await page.reload({ waitUntil: "load" });
  check(
    "the desk comes back after a reload",
    !!(await until("chat panel", () => page.$('.zt-panel[data-type="chat"]'))),
  );
  const back = await until("settings back", async () =>
    (await page.$('.zt-panel[data-type="settings"]')) ? rectOf("settings") : null,
  );
  check(
    "and in the theme that was chosen",
    await page.evaluate(
      () =>
        window.zataku.themes.selected === "ember-test" &&
        getComputedStyle(document.querySelector(".zt-root")).getPropertyValue("--zt-bg").trim() ===
          "#1c1917",
    ),
  );
  check(
    "with its panels where they were",
    back.x < 60 && Math.abs(back.w - 360) < 3 && Math.abs((await rectOf("chat")).w - chat0.w) < 2,
    `settings x ${Math.round(back.x)}, w ${Math.round(back.w)}`,
  );
  await page.screenshot({ path: "tests/shots/desk.png" });
  const widgetBack = await until("the widget back", async () =>
    (await frameWith("#wask")) ? where(await run("panels.layout"), "widget:forecast") : null,
  );
  check(
    "a widget comes back after a reload, where and as big as it was",
    ["x", "y", "width", "height"].every((k) => Math.abs(widgetBack[k] - widgetBefore[k]) < 2),
    `${JSON.stringify(widgetBefore)} then ${JSON.stringify(widgetBack)}`,
  );
  await run("widgets.close", { id: "forecast" });
  await page.reload({ waitUntil: "load" });
  await until("the app", () => page.evaluate(() => !!window.zataku));
  await until("chat panel", () => page.$('.zt-panel[data-type="chat"]'));
  check(
    "a widget that was closed is gone for good",
    await page.evaluate(() => !window.zataku.panels.list().some((p) => p.type.id === "widget")),
  );
  if (acp) {
    check(
      "acp: after a reload, the session comes back from the agent",
      await until(
        "the history",
        async () =>
          (await page.evaluate(() => window.zataku.agents.active?.id === "acp:mock")) &&
          (await logText()).includes("Hello from the mock agent.") &&
          (await logText()).includes("You chose: yes"),
        15_000,
      ),
    );
    check(
      "and is in the session picker, by the title the agent gave it",
      await until("the title", () =>
        page.$eval(".zt-chat-session", (e) => e.textContent.includes("Mock: hello")),
      ),
    );
    await page.evaluate(() => window.zataku.agents.activate("mcp-bench"));
  }
} catch (e) {
  check(e.message, false);
  await page.screenshot({ path: "tests/shots/failure.png" }).catch(() => {});
}
cdn.close();
for (const p of problems) console.log(`  ${p}`);
check("no console errors", problems.length === 0);
await browser.close();
process.exit(failed ? 1 : 0);
