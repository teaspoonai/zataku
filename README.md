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
- **Widgets**: the agent writes a small page (a forecast, a table, a checklist) and it shows in a
  window of its own, sandboxed, in the app's theme, and is there again after a reload.
- **Screenshots for the agent**: it can see the whole app, the backdrop or a panel, when the user
  lets it.
- **A backdrop** behind it all, left empty for the app: a 3D stage, a video, a canvas, or nothing.

Agents are plugins. Three are included: **OpenClaw** (a gateway over WebSocket), **ACP agents**
(anything that speaks the [Agent Client Protocol](https://agentclientprotocol.com): Claude Code,
Hermes, Codex, Gemini CLI, goose, ..., started for the page by the server), and the **MCP bench** (no model:
you call the tools yourself, for building and checking MCP servers and their apps).

The agent sees the desk and works it: it can read where the panels are, open, move, resize and
expand them, show widgets it writes, and switch the theme, and it is told what the user does with
them.

Plain TypeScript and the DOM; no UI framework. Vite for development.

![The example app in a loaded theme: the chat docked on the right, Settings floating, the middle of the desk free](docs/screenshot.png)

**Contents:** [Try it](#try-it) · [How it fits together](#how-it-fits-together) ·
[A plugin](#a-plugin) · [Where panels go](#where-panels-go) · [Themes](#themes) ·
[Commands](#commands) · [Widgets](#widgets) · [Screenshots](#screenshots) · [An agent](#an-agent) · [Apps](#apps) ·
[ACP agents](#acp-agents) · [Running it](#running-it) ·
[OpenClaw](#openclaw) · [Tests](#tests) · [Status](#status) · [Built with](#built-with)

## Try it

Needs Node 20 or later.

```sh
npm install
npm run dev          # http://localhost:5273 (the app sandbox takes the next port, 5274)
```

Or without Vite, as it would be deployed (see [Running it](#running-it)):

```sh
npm run build && npm start
```

The example app (`examples/app.ts`) starts on the MCP bench, connected to a demo MCP server the
dev server mounts at `/demo/mcp`. In the chat:

```
show_counter {"start": 3}
```

A counter app opens in the log. Its **+1** calls a tool on its server; **Own window** moves it to
a panel; **Tell the agent** adds context to the conversation.

To talk to Claude Code instead, pick it in the chat's agent menu: the dev server starts it through
its ACP adapter (`npx @agentclientprotocol/claude-agent-acp`, with the login Claude Code already
has on this machine), and it can work the panels. Try "open the settings on the left". See
[ACP agents](#acp-agents) to add others.

To talk to an OpenClaw agent, open Settings (⚙), press **Use** under OpenClaw, and enter the
gateway's URL. See [OpenClaw](#openclaw) for what the gateway needs.

## How it fits together

```
src/core      the shell: plugins, commands and the palette, a store, the three layers (backdrop, desk, dock)
src/panels    the desk (laid out by Dockview): panel types, where they go, the free area, the dock
src/agent     what an agent is to the shell (AgentConnection), the hub of registered agents, desk notes
src/apps      the MCP Apps host: one view = a sandboxed frame + the bridge that speaks to it
src/theme     themes: the VS Code theme reader, the theme in use, the colours apps are given
themes/       a few themes to start with (VS Code theme files)
src/chat      the chat plugin: the chat panel, app panels, settings
src/widgets   widgets: pages the agent writes, shown in the app sandbox
src/bridge    the page's end of the command bridge (commands as the agent's tools)
plugins/      agents: openclaw, acp, mcp-bench
server/       the server side: the app sandbox (its own origin), the command bridge, the ACP relay
              (host.ts puts them together), and what runs them: the Vite plugin, the standalone server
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

A type with `restores: true` comes back where it was after a reload, like a dock panel, for each
instance: its `mount` gets no params then, and finds what to show by `panel.key` (widgets do this).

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
`"bridge": true` in `zataku.config.json`, which serves them at `/zataku/mcp`. The title and
description the palette shows are what the agent reads. Out of the box the agent has the desk
and the theme; nothing else is exposed unless a plugin says so:

| Command                                                     | What the agent can do                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `panels.layout`                                             | read where each open panel is and how big, which is in front, the free area                           |
| `panels.open {panel, place?}`                               | open a panel, or move any open one (an app's window, a widget): docked on an edge, or floating        |
| `panels.close {panel}`                                      | close one                                                                                             |
| `panels.resize {panel, width?, height?}`                    | resize one (docked: across its edge; floating: either way); the others keep theirs                    |
| `panels.focus {panel}`                                      | bring one to the front                                                                                |
| `panels.expand {panel, expanded?}`                          | let one fill the screen, or put it back                                                               |
| `theme.set {theme}`                                         | switch the theme                                                                                      |
| `widgets.show {html, title?, id?, place?, width?, height?}` | show a page it writes; the same id replaces it in place                                               |
| `screen.capture {target?}`                                  | see the app, the backdrop or a panel (as a picture), if the user allows ([Screenshots](#screenshots)) |
| `widgets.close {id}`                                        | take one away                                                                                         |

`/zataku/mcp` acts on the page that connected last; `/zataku/mcp?page=<id>` on one page only, and
that is the address the app hands to an agent it starts itself (an ACP agent), as
`shell.agents.toolServer`.

**Desk notes.** With `deskNotes()` the agent is told what the user does with the panels, as a
note for its next turn ("The user moved the Settings panel (now floating)."): changes close
together are told once they settle, and what the agent did itself isn't told back to it.

To give them to an OpenClaw agent, add the server on the gateway host (the dev server must be
reachable from there: `npm run dev -- --host`):

```sh
openclaw mcp set zataku '{"url":"http://<this machine>:5273/zataku/mcp","transport":"streamable-http"}'
```

Whoever can reach that address can run the exposed commands in the open page, so keep it on a
network you trust.

### Widgets

With `widgets()` the agent can show the user a page it writes, in a window of its own:
`widgets.show {html, title, id?, place?, width?, height?}`. Asked for the weather "as a widget", it
looks the forecast up and shows it; asked again, it replaces it in place (same id).

A widget runs as an MCP App does, in the app sandbox on an origin of its own with no network, so
its data is in its HTML. **Where widgets may load from** is the user's list, in Settings →
Widgets: origins (like `https://cdn.jsdelivr.net`) that widgets may load scripts, styles, images,
fonts and media from, so a widget can use a library from a CDN instead of carrying it. It is empty
at first. Fetching data stays shut either way, and the agent is told which sources it has (and
not to paste large encoded data into a widget: a long string copied by hand breaks on one wrong
character). Each origin on the list sees the user's address when a widget loads from it, and
runs its code in the widget: allow only ones you trust. It is wrapped in a page that speaks the MCP Apps handshake for it and
gives it the app's look: the theme's colours and fonts as the spec's CSS variables
(`--color-background-primary`, `--color-text-primary`, `--font-sans`, ...), which follow the theme,
and plain styles for text, tables and buttons. A script in it can send the agent a message as the
user (`zataku.send("…")`). Widgets are kept in the browser's storage and come back where they were
after a reload; closing one forgets it. Its panel id is `widget:<id>`, so the panel commands move
and resize it.

### Screenshots

The agent can look: `screen.capture {target}` gives it a picture of the whole app (`"app"`), the
backdrop (`"backdrop"`), or an open panel (its id), scaled to fit 1280 pixels, as an MCP image.
A browser makes a page work for a picture of itself, so there are three ways, tried in turn:

1. **Its own picture.** A backdrop registers one (`shell.screen.setBackdrop(() => …)`: a 3D stage
   renders its frame), and a panel type can have `capture(panel)`. Exact, and only that thing.
2. **The shared tab.** When the user has shared the tab (Settings, or when asked), the real pixels,
   apps and widgets included, cropped to the target. The browser asks once and shows that the tab
   is shared until it is stopped.
3. **The page drawn again** ([modern-screenshot](https://github.com/qq15725/modern-screenshot)),
   with no prompt. What runs in another origin's frame (an MCP App, a widget) comes out blank, and
   the agent is told so.

Whether the agent may is the user's setting (Settings → Screen): **ask each time** (the
default), allow, or never. Asking puts the question under the chat (Allow / Allow, and share the
tab / Always allow / Don't allow), and a panel that was captured flashes, so it is never done
unseen. `shell.questions.ask()` is how the app asks the user anything of its own, and
`shell.settings.add()` how a plugin adds a section to Settings; the chat shows
the questions. In the chat, pictures a tool gave back show with it.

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
| `answer()`     | the agent's questions in the log (a message with `ask`), answered with a button                           |
| `settings()`   | a section in the Settings panel                                                                           |

Besides text, a message can be the agent's thinking (`thought`, shown folded), a tool call
(`tool`: its title, kind, status, input and output), its plan (`plan`), a question (`ask`) or an
MCP App view (`app`). The chat draws each.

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

## ACP agents

An [ACP](https://agentclientprotocol.com) agent runs as a process and talks over its stdin and
stdout, and a page can't start a process. So the server starts it: the ACP relay
(`server/acp.ts`) starts the agents its config names, one process per page that connects, and
passes the messages through a WebSocket. The page is the ACP client (`plugins/acp`, with the
official [TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)).

```jsonc
// zataku.config.json: read by the dev server and the standalone server alike
{
  "bridge": true,
  "acp": {
    "agents": {
      "claude": {
        "name": "Claude Code",
        "command": "npx",
        "args": ["-y", "@agentclientprotocol/claude-agent-acp"],
      },
      "hermes": { "name": "Hermes", "command": "hermes", "args": ["acp"] },
      "gemini": { "name": "Gemini CLI", "command": "gemini", "args": ["--acp"] },
      "codex": {
        "name": "Codex",
        "command": "npx",
        "args": ["-y", "@agentclientprotocol/codex-acp"],
      },
    },
  },
}
```

```ts
// the app
await shell.use(chat(), agentCommands(), deskNotes(), acp());
```

Each becomes an agent in the chat's menu. It starts when picked, and stops when the page goes or
another agent is picked. What it covers:

- **Turns**: the reply streams in, with the agent's thinking folded above it, its tool calls (each
  opens to what it was given and what came back) and its plan as it goes. Stop cancels the turn.
- **Questions**: when the agent asks before it acts (`session/request_permission`), the options
  are buttons in the log.
- **The app's commands**: the agent is handed the command bridge as an MCP server when it starts
  a session, so it can work the desk with no setup: over HTTP when it takes that, otherwise as a
  command it runs (`server/mcp-stdio.mjs`, the kind every ACP agent must accept) that passes the
  messages on to the bridge.
- **Sessions**: an agent that can load a session gets its conversation back after a reload, and
  the session picker lists them (the agent's own list, or the ones started here).
- **Notes** (desk notes, an app's context) go with the next prompt: ACP has no other way to give
  an agent context.

Agents run where the server runs, with the server's environment: sign each in there first (for
Claude Code, its usual login). **The folder an agent works in** is set in Settings, under the
agent ("Works in"; `~` is the home folder), and changing it starts the agent there; each folder
keeps its own sessions. Left empty, it is the config's `cwd` (the server's folder by default). The
relay checks every folder the page asks for: it must exist, and with `folders` in the config, be
one of those or inside one:

```ts
"claude": { "command": "npx", "args": ["-y", "@agentclientprotocol/claude-agent-acp"], "cwd": "~/agent-work", "folders": ["~/agent-work", "~/projects"] }
```

The page offers no files or terminal of its own; the agent uses its own. The only MCP server the
page may hand an agent as a command to run is that bridge: the relay refuses any other. Only agents in the config
are started, and only for a page from the server's own origin; whoever can reach the server can
still start them, so keep it on a network you trust. `ZATAKU_ACP_LOG=1` copies their stderr to the
server's console.

Not covered yet: the agent's modes and slash commands, images in prompts, signing in from the
page, and agents on another machine (ACP's remote transport is still a draft).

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

## Running it

`npm run dev` is for working on zataku. To run an app without Vite, build it and start the
standalone server: one Node process that serves the built page and runs its server side (the
sandbox, the command bridge, the ACP relay, the demo MCP server), from the same
`zataku.config.json` the dev server reads.

```sh
npm run build        # the page into dist/, the server into dist-server/
npm start            # http://127.0.0.1:5273, the sandbox on 5274
node dist-server/cli.js --port 8080 --host 0.0.0.0 --config my.config.json
```

| Setting (file / flag)                | What it is                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `port` / `--port` (or `PORT`)        | the page's port (default 5273)                                             |
| `host` / `--host` (or `HOST`)        | the interface (default 127.0.0.1: this machine only)                       |
| `sandboxPort` / `--sandbox-port`     | the app sandbox's port (default: port + 1)                                 |
| `origins` / `--origin`               | other addresses the page is reached at (a proxy's, a name)                 |
| `sandboxOrigin` / `--sandbox-origin` | where the browser reaches the sandbox, behind a proxy                      |
| `dir` / `--dir`                      | the built app (default `dist`)                                             |
| `bridge`, `demo`, `acp`              | the server side, as in [Commands](#commands) and [ACP agents](#acp-agents) |

The page is told where the sandbox is when it is served, so one build runs on any port. The
sandbox must be an origin of its own: behind a proxy, give it its own name (or port) and say so
with `sandboxOrigin`, and list the page's public address in `origins` (only pages there may
embed it, and a name that isn't listed gets no agents and no commands: that is what stops
another site pointing its own name at this server). Packages stay in `node_modules`, so a deployment is the repository, `npm ci`, and the
two built folders. `startServer()` (`server/server.ts`) is the same server for code, a desktop
app's main process say.

It listens on this machine only unless told otherwise. Whoever can reach it can run the app's
commands and start its agents, so put it on a network you trust (or behind a proxy that signs
people in) before giving it `--host 0.0.0.0`.

## Tests

```sh
npm test             # unit tests (vitest)
npm run typecheck    # tsc, strict plus noUncheckedIndexedAccess and exactOptionalPropertyTypes
npm run lint         # oxlint (correctness + suspicious; `npm run lint:fix` applies fixes)
npm run format:check # prettier; `npm run format` writes

# end to end in headless Chrome (expects it at /usr/bin/google-chrome), against the running dev server
ZATAKU_MOCK_GATEWAY=5290 ZATAKU_MOCK_ACP=1 npm run dev
ZATAKU_MOCK_GATEWAY=5290 ZATAKU_MOCK_ACP=1 npm run e2e

# or against the standalone server (no stand-in gateway there)
npm run build && node dist-server/cli.js --config tests/standalone.config.json --port 5373
ZATAKU_MOCK_ACP=1 npm run e2e -- http://localhost:5373/
```

The end-to-end run drives the example app with a real pointer: panels dock, float, resize and
come back after a reload; an app opens from a tool call, loads through the sandbox origin, calls
its server, and keeps running as its panel moves; commands run from the palette and as an agent's
tools; the agent reads the layout and moves, resizes, focuses and expands panels; a widget shows
in the sandbox in the app's look, is replaced in place, sends the agent a message, and comes back
after a reload where it was; screenshots are asked for, refused and allowed, come from a backdrop's
own picture, the page, and the shared tab (a widget's colour shows only there), and arrive through
the bridge as an MCP image; themes change and a VS Code theme file loads. With `ZATAKU_MOCK_GATEWAY` it also runs the OpenClaw plugin against a
stand-in gateway (`tests/mock-gateway.ts`), and with `ZATAKU_MOCK_ACP` the ACP plugin against a
stand-in agent the relay starts (`tests/mock-acp-agent.mjs`): a streamed turn with its thinking, a
plan and a tool call, a question answered, Stop, desk notes reaching the agent, the agent opening
a panel, making a widget and taking a screenshot through the app's commands, and the session coming
back after a reload.

## Status

Working and tested: the shell, panels, themes, commands and the palette, the command bridge (driven
from the MCP bench and from an ACP agent), desk notes, widgets, screenshots, the chat, the MCP Apps host, the MCP bench,
the ACP relay and plugin (against the stand-in agent, and by hand with Claude Code through its
adapter: it took the app's commands, asked before using one, and opened a panel).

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
- [modern-screenshot](https://github.com/qq15725/modern-screenshot) draws the page for screenshots.
- [markdown-it](https://github.com/markdown-it/markdown-it) and [DOMPurify](https://github.com/cure53/DOMPurify) render replies.
- The [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) (Apache-2.0) speaks
  ACP; [ws](https://github.com/websockets/ws) carries it on the server.
- [`@noble/ed25519`](https://github.com/paulmillr/noble-ed25519) signs the OpenClaw device handshake.
- The bundled themes use the [Dracula](https://draculatheme.com), [Nord](https://www.nordtheme.com) and
  [Solarized](https://ethanschoonover.com/solarized) palettes.

MIT licence: see [LICENSE](LICENSE).
