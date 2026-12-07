// node spike/run.mjs  (dev server running): measures what the spike asks, prints the answers
import puppeteer from "puppeteer-core";
const base = process.argv[2] ?? "http://localhost:5273/spike/dockview.html";
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: "new",
  defaultViewport: { width: 1280, height: 800 },
});
const out = (k, v) =>
  console.log(`${k.padEnd(58)} ${typeof v === "string" ? v : JSON.stringify(v)}`);
const frameId = async (page) => {
  for (let i = 0; i < 50; i++) {
    const f = page.frames().find((x) => x !== page.mainFrame());
    const id = f && (await f.$eval("#id", (e) => e.textContent).catch(() => ""));
    if (id) return id;
    await new Promise((r) => setTimeout(r, 100));
  }
  return "(no frame)";
};
const settle = () => new Promise((r) => setTimeout(r, 400));

for (const renderer of ["always", "onlyWhenVisible"]) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}?renderer=${renderer}`, { waitUntil: "load" });
  console.log(`\n== renderer: ${renderer}`);
  await page.evaluate(() => {
    api.addPanel({ id: "a", component: "text", title: "A" });
    api.addPanel({
      id: "app",
      component: "frame",
      title: "App",
      position: { referencePanel: "a", direction: "right" },
    });
    api.addPanel({
      id: "b",
      component: "text",
      title: "B",
      position: { referencePanel: "a", direction: "below" },
    });
  });
  const id0 = await frameId(page);
  const step = async (name, fn) => {
    try {
      await page.evaluate(fn);
    } catch (e) {
      out(`frame after: ${name}`, `THREW ${e.message.split("\n")[0]}`);
      return;
    }
    await settle();
    const id = await frameId(page);
    out(`frame after: ${name}`, id === id0 ? "same document" : `RELOADED (${id0} -> ${id})`);
  };
  await step("another tab shown over it, then back", () => {
    api.addPanel({
      id: "c",
      component: "text",
      title: "C",
      position: { referencePanel: "app", direction: "within" },
    });
    api.getPanel("app").api.setActive();
  });
  await step("moved into another group (as a tab)", () =>
    api.getPanel("app").api.moveTo({ group: api.getPanel("a").group, position: "center" }),
  );
  await step("split out to a new group", () =>
    api.getPanel("app").api.moveTo({ group: api.getPanel("b").group, position: "right" }),
  );
  await step("made floating", () =>
    api.addFloatingGroup(api.getPanel("app"), { x: 300, y: 200, width: 320, height: 240 }),
  );
  await step("docked back into the grid", () =>
    api.getPanel("app").api.moveTo({ group: api.getPanel("a").group, position: "bottom" }),
  );
  await step("moved to a right edge group", () => {
    api.addEdgeGroup("right", { id: "edge-right", initialSize: 320 });
    api.getPanel("app").api.moveTo({ group: api.getGroup("edge-right"), position: "center" });
  });
  await step("edge group collapsed and expanded", () => {
    api.setEdgeGroupVisible("right", false);
    api.setEdgeGroupVisible("right", true);
  });
  const saved = await page.evaluate(() => JSON.stringify(api.toJSON()));
  out("layout JSON size, chars", saved.length);
  out("layout JSON top-level keys", await page.evaluate((s) => Object.keys(JSON.parse(s)), saved));
  await step("layout restored from its own JSON", () => {
    const j = api.toJSON();
    api.fromJSON(j);
  });
  if (errors.length) out("page errors", errors);
  await page.close();
}

// the backdrop: does it show through, and do clicks reach it?
const probe = (page) =>
  page.evaluate(() => {
    const e = document.elementFromPoint(400, 400);
    return {
      topmostAtCentre: e ? (e.id || e.className || e.tagName).toString().slice(0, 50) : null,
    };
  });
const pixel = async (page) => {
  // is the backdrop's blue visible at the centre?
  const shot = await page.screenshot({
    clip: { x: 400, y: 400, width: 1, height: 1 },
    encoding: "binary",
  });
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
    return b > r + 40 ? `backdrop visible (rgb ${r},${gr},${b})` : `covered (rgb ${r},${gr},${b})`;
  }, Buffer.from(shot).toString("base64"));
};
const fresh = async () => {
  const page = await browser.newPage();
  await page.goto(`${base}?renderer=always`, { waitUntil: "load" });
  return page;
};

console.log("\n== backdrop A: nothing in the centre, panels only in edge groups");
let page = await fresh();
await page.evaluate(() => {
  api.addEdgeGroup("right", { id: "edge-right", initialSize: 340 });
  api.addPanel({
    id: "chat",
    component: "text",
    title: "Chat",
    position: { referenceGroup: "edge-right" },
  });
});
await settle();
out("as shipped", { ...(await probe(page)), centre: await pixel(page) });
await page.mouse.click(640, 400);
out(
  "as shipped: click on the centre reaches the backdrop",
  await page.evaluate(() => window.clicks > 0),
);
await page.addStyleTag({
  content: `.dv-dockview, .dv-grid-view, .dv-shell, .dv-dockview .dv-branch-node, .dv-dockview .dv-view { background: transparent !important; } .dv-watermark, .dv-watermark-container { display: none !important; }
  #dock, #dock .dv-dockview, #dock .dv-grid-view, #dock .dv-shell, #dock .dv-split-view-container, #dock .dv-view-container, #dock .dv-view { pointer-events: none; } #dock .dv-groupview, #dock .dv-sash, #dock .dv-resize-container { pointer-events: auto; }`,
});
await settle();
out("with CSS overrides", { ...(await probe(page)), centre: await pixel(page) });
await page.mouse.click(640, 400);
out("with CSS overrides: click reaches the backdrop", await page.evaluate(() => window.clicks > 0));
out(
  "with CSS overrides: the chat panel still takes clicks",
  await page.evaluate(() => {
    const e = document.elementFromPoint(1100, 400);
    return !!e?.closest(".dv-groupview");
  }),
);
out(
  "free area (viewport minus the edge group)",
  await page.evaluate(() => {
    const r = document.querySelector(".dv-groupview").getBoundingClientRect();
    return [0, 0, Math.round(r.left), Math.round(innerHeight)];
  }),
);
await page.screenshot({ path: "spike/A-empty-centre.png" });
// can a panel still be dragged into the empty centre afterwards? (API-level: add to the grid)
out(
  "a panel can still be added to the grid",
  await page.evaluate(() => {
    try {
      api.addPanel({
        id: "video",
        component: "text",
        title: "Video",
        position: { direction: "left" },
      });
      return true;
    } catch (e) {
      return String(e);
    }
  }),
);
await settle();
await page.screenshot({ path: "spike/A-with-grid-panel.png" });
await page.close();

console.log("\n== backdrop B: a see-through, headerless 'stage' panel holds the centre");
page = await fresh();
await page.evaluate(() => {
  const stage = api.addPanel({
    id: "stage",
    component: "stage",
    title: "Stage",
    renderer: "onlyWhenVisible",
  }); // inside its group, so CSS can find the group
  stage.group.header.hidden = true;
  stage.group.locked = "no-drop-target";
  api.addPanel({
    id: "chat",
    component: "text",
    title: "Chat",
    position: { referencePanel: "stage", direction: "right" },
    initialWidth: 340,
  });
  api.addPanel({
    id: "notes",
    component: "text",
    title: "Notes",
    position: { referencePanel: "stage", direction: "below" },
    initialHeight: 200,
  });
});
await page.addStyleTag({
  content: `.dv-dockview, .dv-grid-view, .dv-shell, .dv-dockview .dv-branch-node, .dv-dockview .dv-view { background: transparent !important; }
  .dv-groupview:has([data-stage]), .dv-groupview:has([data-stage]) * { background: transparent !important; pointer-events: none; }
  #dock, #dock .dv-dockview, #dock .dv-grid-view, #dock .dv-shell, #dock .dv-split-view-container, #dock .dv-view-container, #dock .dv-view { pointer-events: none; } #dock .dv-groupview:not(:has([data-stage])), #dock .dv-sash, #dock .dv-resize-container { pointer-events: auto; }
  #dock .dv-render-overlay { pointer-events: auto; }`,
});
await settle();
const before = await page.evaluate(() => window.clicks);
out("stage panel", { ...(await probe(page)), centre: await pixel(page) });
await page.mouse.click(645, 405); // the backdrop's button
out(
  "click on the stage reaches the backdrop",
  await page.evaluate((b) => window.clicks > b, before),
);
out(
  "free area = the stage panel's rect",
  await page.evaluate(() => {
    const r = document.querySelector("[data-stage]").getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  }),
);
out(
  "the stage refuses panels dropped into it (locked)",
  await page.evaluate(() => api.getPanel("stage").group.locked),
);
await page.screenshot({ path: "spike/B-stage-panel.png" });
// and an app frame beside the stage still survives a move (it keeps the "always" renderer)
await page.evaluate(() =>
  api.addPanel({
    id: "app",
    component: "frame",
    title: "App",
    position: { referencePanel: "chat", direction: "within" },
  }),
);
const idB = await frameId(page);
await page.evaluate(() =>
  api.addFloatingGroup(api.getPanel("app"), { x: 200, y: 150, width: 320, height: 240 }),
);
await settle();
out("an app floated over the stage keeps its document", (await frameId(page)) === idB);
out(
  "clicks on the floating app don't fall through",
  await page.evaluate(
    () =>
      !!document
        .elementFromPoint(300, 300)
        ?.closest(".dv-resize-container, .dv-render-overlay, .dv-groupview"),
  ),
);
await page.screenshot({ path: "spike/B-floating-over-stage.png" });
await browser.close();
