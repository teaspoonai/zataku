# zataku

A base layer for web applications where people work with an AI agent. It gives an app the parts
they all need, and nothing about what the app itself is:

- **A conversation** with an agent, typed or spoken.
- **Panels** on a desk, which the user, a plugin or the agent can open: docked around the middle
  (tabs where several share a place) or floating, moved by dragging a tab, remembered.
- **MCP Apps** ([SEP-1865](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)):
  when the agent calls a tool that has a UI, the UI appears, in the chat or in a window of its own.
- **Commands**: everything the app can do has a name. The palette (Ctrl/⌘+K), key bindings and the
  agent all run the same ones.
- **Themes** in VS Code's colour theme format: any of its theme files works as it is. The user
  picks or loads one, the agent can switch, and MCP Apps are given the same colours.
- **A backdrop** behind it all, left empty for the app: a 3D stage, a video, a canvas, or nothing.

Agents are plugins. Two are included: **OpenClaw** (a gateway over WebSocket) and the **MCP bench**
(no model: you call the tools yourself, for building and checking MCP servers and their apps).

Plain TypeScript and the DOM; no UI framework. Vite for development.

![The example app in a loaded theme: the chat docked on the right, Settings floating, the middle of the desk free](docs/screenshot.png)

**Contents:** [Try it](#try-it) · [How it fits together](#how-it-fits-together) ·
[A plugin](#a-plugin) · [Where panels go](#where-panels-go) · [Themes](#themes) ·
[Commands](#commands) · [An agent](#an-agent) · [Apps](#apps) · [OpenClaw](#openclaw) ·
[Tests](#tests) · [Status](#status) · [Built with](#built-with)

## Try it

Needs Node 20 or later.

```sh
npm install
npm run dev          # http://localhost:5273 (the app sandbox takes the next port, 5274)
```

The example app (`examples/app.ts`) starts on the MCP bench, connected to a demo MCP server the
dev server mounts at `/demo/mcp`. In the chat:

```
show_counter {"start": 3}
```

A counter app opens in the log. Its **+1** calls a tool on its server; **Own window** moves it to
a panel; **Tell the agent** adds context to the conversation.

To talk to an OpenClaw agent, open Settings (⚙), press **Use** under OpenClaw, and enter the
gateway's URL. See [OpenClaw](#openclaw) for what the gateway needs.

## How it fits together

```
src/core      the shell: plugins, commands and the palette, a store, the three layers (backdrop, desk, dock)
src/panels    the desk (laid out by Dockview): panel types, where they go, the free area, the dock
src/agent     what an agent is to the shell (AgentConnection), and the hub of registered agents
src/apps      the MCP Apps host: one view = a sandboxed frame + the bridge that speaks to it
src/theme     themes: the VS Code theme reader, the theme in use, the colours apps are given
themes/       a few themes to start with (VS Code theme files)
src/chat      the chat plugin: the chat panel, app panels, settings
src/bridge    the page's end of the command bridge (commands as the agent's tools)
plugins/      agents: openclaw, mcp-bench
server/       the app sandbox (its own origin), the command bridge, the Vite plugin that runs them
examples/     the example app and the demo MCP server
```

An app is the shell plus plugins. zataku isn't packaged as a library yet: an app lives in this
repository (start from `examples/app.ts`) or imports from a checkout of it, by path:

```ts
import "zataku/src/styles.css";
import { createShell, chat } from "zataku/src";
import { openclaw } from "zataku/plugins/openclaw";

const shell = createShell(document.getElementById("app")!);
await shell.use(chat(), openclaw({ url: "ws://gateway.local:18789" }), myPlugin());
shell.start();
```

Plugins don't import each other. They meet through the shell: `shell.panels`, `shell.agents`,
`shell.commands`, `shell.themes`, `shell.backdrop`, `shell.storeFor(id)`.

### A plugin

```ts
const notes = (): Plugin => ({
  id: "notes",
  setup(shell) {
    return shell.panels.register({
      id: "notes",
      title: "Notes",
      icon: "📝",
      dock: true,
      mount({ body, panel }) {
        body.textContent = "…";
        // tell the agent something without asking for a reply
        panel.addTool("↗", "Share with the agent", () =>
          shell.agents.active?.note?.("The user opened their notes."),
        );
        return () => {
          /* runs when the panel closes */
        };
      },
    });
  },
});
```

A plugin that draws behind everything (a 3D scene, for one) puts its canvas in `shell.backdrop`.

### Where panels go

The desk is laid out by [Dockview](https://dockview.dev) (MIT, the free package only). A panel
type says where it first appears, and the user takes it from there:

```ts
shell.panels.register({
  id: "notes",
  title: "Notes",
  dock: true,
  place: "left",
  size: { w: 320, h: 400 },
  mount,
});
shell.panels.open("notes", { place: "float" }); // or move one that is open
shell.panels.get("notes")?.setMode("fullscreen"); // fill the desk; "window" puts it back
```

`place` is an edge (`left`, `right`, `top`, `bottom`: panels on the same edge are tabs) or
`float` / `center`. The user moves a panel by its tab or title bar: onto another panel to join
it, into the middle of the free area to float it, near a side of the free area to dock it on
that edge. Docked panels keep their size when the window or the set of panels changes;
the middle takes the difference.

**The free area.** The middle of the desk, which no docked panel covers, is see-through, and
clicks there reach the backdrop. A backdrop that wants its subject in view reads it:

```ts
shell.panels.area(); // { x, y, w, h } in the root's coordinates
shell.panels.events.on("area", (rect) => stage.frame(rect));
// or in CSS: var(--zt-free-x), --zt-free-y, --zt-free-w, --zt-free-h on the root
```

Panel content is never re-parented when a panel moves, so a frame in it (an MCP App, a video)
keeps running. `shell.panels.dockview` is Dockview's own API, for what isn't covered here.

### Themes

There is no theme format of our own. A theme is a
[VS Code colour theme](https://code.visualstudio.com/api/references/theme-color) file: the JSON an
extension ships, comments and all. The shell is drawn with about a dozen colours; each is the
first of a few keys the theme sets (`editor.background`, `sideBar.background`, `foreground`,
`button.background`, `errorForeground`, ...) and is worked out from the others when it sets none,
so a sparse theme still gives a whole look. Where a theme's choice can't be read (a border the
colour of its background, button text that doesn't stand out) it is replaced.

```ts
import { fromVSCode } from "zataku/src";
import { bundledThemes } from "zataku/themes"; // Dracula, Nord, Solarized Light

for (const t of bundledThemes) shell.themes.add(t);
shell.themes.add(fromVSCode(await (await fetch("/my-theme.json")).text()));
shell.themes.use("nord"); // or "system": dark or light with the device
shell.themes.events.on("change", () => stage.recolor(shell.themes.current.colors));
```

The user picks a theme in Settings, or loads a theme file there (it is kept in the browser's
storage). Every theme is in the palette, and the agent has `theme.set {theme}`.

The colours are custom properties on the root (`--zt-bg`, `--zt-surface`, `--zt-text`,
`--zt-accent`, ...), which your own panels can use. MCP Apps are given the same theme under the
[style variables](https://modelcontextprotocol.io) the MCP Apps spec names
(`--color-background-primary`, `--color-text-primary`, ...), at start and whenever it changes;
the demo app shows how an app applies them.

Not read from a theme file: `include` (give the merged file), and the syntax colours
(`tokenColors`), since nothing here highlights code yet.

### Commands

A command is a named thing the app can do. Register one and it is in the palette, on its key, and
callable from code (`shell.commands.run(id, args)`):

```ts
shell.commands.register({
  id: "notes.add",
  title: "Add a note",
  description: "Write a line into the user's notes.",
  keys: "Mod+Shift+N", // optional
  input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  agent: true, // the agent may run it
  run: ({ text }) => {
    addNote(String(text));
    return "Added.";
  },
});
```

Every dock panel gets a show/hide command; there are commands to dock or float the front panel
and to reset the layout. The palette lists the commands that need no arguments.

**The agent's side.** Commands marked `agent: true` are offered to the agent as two MCP tools,
`list_commands` and `run_command`, by the command bridge: `agentCommands()` in the app, and
`zataku({ bridge: true })` in the Vite config, which serves them at `/zataku/mcp`. The title and
description the palette shows are what the agent reads. Out of the box the agent can open and
close panels and say where one goes (`panels.open {panel, place}`, `panels.close`); nothing else is exposed unless a plugin says so.

To give them to an OpenClaw agent, add the server on the gateway host (the dev server must be
reachable from there: `npm run dev -- --host`):

```sh
openclaw mcp set zataku '{"url":"http://<this machine>:5273/zataku/mcp","transport":"streamable-http"}'
```

Whoever can reach that address can run the exposed commands in the open page, so keep it on a
network you trust.

### An agent

An agent plugin implements `AgentConnection` (`src/agent/types.ts`) and registers it with
`shell.agents`. A status, a message log and `send()` are required. The rest are capabilities the
UI offers only when they are there:

| Capability     | What it gives the user                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `sessions`     | pick a past conversation, start a new one                                                                 |
| `voice`        | a talk button; captions join the log; `tap()` feeds the agent's speech to anything that follows the sound |
| `appBackend()` | MCP App views for the agent's tool calls                                                                  |
| `note()`       | context for the agent's next turn, with no reply asked for                                                |
| `abort()`      | a Stop button while a reply arrives                                                                       |
| `settings()`   | a section in the Settings panel                                                                           |

### Apps

`AppView` (`src/apps/view.ts`) hosts one MCP App against an `McpAppBackend`: where the app's HTML
comes from and where its tool calls go. It implements the stable 2026-01-26 revision with the
official `@modelcontextprotocol/ext-apps` bridge:

- The app's HTML runs behind a **sandbox proxy on another origin**, under a
  Content-Security-Policy built from what the app's resource declared (nothing declared: no network).
- The app gets the tool call's input and result, may call its own server's tools (never
  model-only ones), read its resources, open links, send a message, and update the model's context.
- **Display modes**: `inline` is the chat log, `pip` a panel, `fullscreen` that panel expanded.
  The user moves an app with the button on its card; the app can ask with
  `ui/request-display-mode`. Where the browser has `Element.moveBefore` the app keeps running
  across the move; elsewhere it starts again.

## OpenClaw

The plugin is a browser operator client, like OpenClaw's own Control UI.

- Add the app's origin to the gateway's `allowedOrigins`.
- The first connection needs the gateway token (Settings; it is used once and not saved) or an
  approval on the gateway host: `openclaw devices approve <id>`. After that the browser has its
  own device token.
- MCP Apps need `openclaw config set mcp.apps.enabled true --strict-json` and a gateway restart.
  The browser must reach the gateway's sandbox listener too (the gateway's port plus one).

What it covers: typed chat with streamed replies, sessions, realtime voice through the gateway
relay, MCP App views, context notes (system events).

## Tests

```sh
npm test             # unit tests (vitest)
npm run typecheck    # tsc, strict plus noUncheckedIndexedAccess and exactOptionalPropertyTypes
npm run lint         # oxlint (correctness + suspicious; `npm run lint:fix` applies fixes)
npm run format:check # prettier; `npm run format` writes

# end to end in headless Chrome (expects it at /usr/bin/google-chrome), against the running dev server
ZATAKU_MOCK_GATEWAY=5290 npm run dev
ZATAKU_MOCK_GATEWAY=5290 npm run e2e
```

The end-to-end run drives the example app with a real pointer: panels dock, float, resize and
come back after a reload; an app opens from a tool call, loads through the sandbox origin, calls
its server, and keeps running as its panel moves; commands run from the palette and as an agent's
tools; themes change and a VS Code theme file loads. With `ZATAKU_MOCK_GATEWAY` it also
runs the OpenClaw plugin against a stand-in gateway (`tests/mock-gateway.ts`).

## Status

Working and tested: the shell, panels, themes, commands and the palette, the command bridge (driven
from the MCP bench), the chat, the MCP Apps host, the MCP bench.

The OpenClaw plugin's chat, sessions and app views pass against the stand-in gateway, which
follows OpenClaw's source; **they have not yet been run against a real gateway from this repo**,
and voice has no automated test. The `mcp.app.*` gateway methods the plugin uses are not in
OpenClaw's documentation.

Not built yet:

- **A 3D stage and WebXR.** The backdrop layer is where a stage goes. Inside an immersive session
  a browser cannot show DOM or frames, so panels there need their own renderer; MCP Apps (sandboxed
  cross-origin frames) cannot be drawn into a canvas at all and would stay on the flat screen.
- **An avatar.** `Voice.tap()` and the voice status are the hooks for one.
- **Skills over MCP** ([SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)).
  The MCP bench lists a server's skills (`/skills`); nothing loads them into an agent. That is the
  agent host's job, and OpenClaw does not appear to support the extension yet.
- OpenClaw's own inline widgets (`show_widget`), packaging as a library, a mobile layout.

## Built with

- [Dockview](https://dockview.dev) lays out the desk.
- The [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) and
  [`@modelcontextprotocol/ext-apps`](https://github.com/modelcontextprotocol/ext-apps) speak MCP and host MCP Apps.
- [markdown-it](https://github.com/markdown-it/markdown-it) and [DOMPurify](https://github.com/cure53/DOMPurify) render replies.
- [`@noble/ed25519`](https://github.com/paulmillr/noble-ed25519) signs the OpenClaw device handshake.
- The bundled themes use the [Dracula](https://draculatheme.com), [Nord](https://www.nordtheme.com) and
  [Solarized](https://ethanschoonover.com/solarized) palettes.

No licence has been chosen for this repository yet.
