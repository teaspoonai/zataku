import { h, fill, errorText } from "../core/dom";
import type { Plugin, Shell } from "../core/shell";
import type { PanelContext } from "../panels/types";
import type { AgentConnection, Message, SessionInfo } from "../agent/types";
import { renderMarkdown } from "./markdown";
import { APP_PANEL, AppViews, type AppEntry } from "./apps";

// The conversation with the active agent, as a panel: the log (replies as markdown, app views
// where their tool calls were), a line for the connection's state, and the input: type, or talk
// when the agent has a voice. The title bar picks the agent (when there is more than one) and
// the session (when the agent keeps several).
// The log is keyed: a message's element stays while the message does, so an app in it loads once
// however much streams around it.

export const CHAT_PANEL = "chat";
export const SETTINGS_PANEL = "settings";

export interface ChatOptions {
  /** the input's placeholder */
  placeholder?: string;
}

export function chat(opts: ChatOptions = {}): Plugin {
  return {
    id: "chat",
    setup(shell) {
      const apps = new AppViews(shell);
      // the app's own questions show under the chat's log: the chat opens for one
      const offQuestions = shell.questions.showing();
      const offAsked = shell.questions.events.on("change", () => {
        if (shell.questions.list().length && !shell.panels.get(CHAT_PANEL))
          shell.panels.open(CHAT_PANEL);
      });
      const offs = [
        offQuestions,
        offAsked,
        shell.panels.register({
          id: CHAT_PANEL,
          title: "Chat",
          icon: "💬",
          dock: true,
          openByDefault: true,
          size: { w: 400, h: 560 },
          place: "right",
          mount: (ctx) => mountChat(ctx, shell, apps, opts),
        }),
        shell.panels.register<AppEntry>({
          id: APP_PANEL,
          title: "App",
          icon: "▣",
          size: { w: 520, h: 420 },
          place: "center",
          mount: ({ panel, body, params }) => apps.mountPanel(params, panel, body),
        }),
        shell.panels.register({
          id: SETTINGS_PANEL,
          title: "Settings",
          icon: "⚙",
          dock: true,
          size: { w: 360, h: 420 },
          place: "left",
          mount: (ctx) => mountSettings(ctx, shell),
        }),
      ];
      const agent = () => shell.agents.active;
      const talking = () => {
        const v = agent()?.voice;
        return !!v && v.status !== "idle" && v.status !== "error";
      };
      offs.push(
        shell.commands.register(
          {
            id: "chat.focus",
            title: "Write a message",
            description: "Open the chat and put the cursor in it.",
            keys: "Mod+/",
            run: () => {
              shell.panels
                .open(CHAT_PANEL)
                .body.querySelector<HTMLElement>(".zt-chat-text")
                ?.focus();
            },
          },
          {
            id: "chat.newSession",
            title: "New session",
            description: "Start a fresh conversation; the current one is kept.",
            enabled: () => !!agent()?.sessions,
            run: async () => {
              const s = agent()!.sessions!;
              await s.switchTo(await s.create());
            },
          },
          {
            id: "chat.stop",
            title: "Stop the reply",
            description: "Stop the reply that is arriving.",
            enabled: () => !!agent()?.abort && !!agent()?.messages.some((m) => m.streaming),
            run: () => agent()!.abort!(),
          },
          {
            id: "voice.start",
            title: "Talk",
            description: "Start a voice call with the agent.",
            enabled: () => !!agent()?.voice && !talking(),
            run: () => agent()!.voice!.start(),
          },
          {
            id: "voice.stop",
            title: "End the voice call",
            enabled: talking,
            run: () => agent()!.voice!.stop(),
          },
          {
            id: "agents.next",
            title: "Switch agent",
            description: "Talk to the next agent that is set up.",
            enabled: () => shell.agents.list().length > 1,
            run: () => {
              const all = shell.agents.list();
              const next = all[(all.indexOf(agent()!) + 1) % all.length]!;
              shell.agents.activate(next.id);
            },
          },
        ),
      );
      return () => offs.forEach((off) => off());
    },
  };
}

// ---------------------------------------------------------------- the chat panel

function mountChat({ panel, body }: PanelContext, shell: Shell, apps: AppViews, opts: ChatOptions) {
  const hub = shell.agents;
  const log = h("div.zt-chat-log", { role: "log", "aria-live": "polite" });
  const status = h("div.zt-chat-status", { hidden: true });
  const input = h("textarea.zt-chat-text", {
    rows: "1",
    placeholder: opts.placeholder ?? "Message…",
    autocomplete: "off",
    "aria-label": "Message",
  });
  const send = h("button.zt-primary", { type: "submit" }, "Send");
  const stop = h(
    "button",
    { type: "button", hidden: true, onclick: () => void hub.active?.abort?.() },
    "Stop",
  );
  const level = h("span.zt-level");
  const talk = h(
    "button.zt-talk",
    {
      type: "button",
      hidden: true,
      title: "Talk",
      "aria-label": "Talk",
      onclick: () => toggleVoice(),
    },
    h("span", { "aria-hidden": "true" }, "🎤"),
    level,
  );
  const form = h("form.zt-chat-input", {}, talk, input, stop, send);
  const agentSelect = h("select.zt-chat-agent", {
    title: "Agent",
    "aria-label": "Agent",
    hidden: true,
    onchange: () => hub.activate(agentSelect.value),
  });
  const sessionButton = h("button.zt-chat-session", {
    type: "button",
    hidden: true,
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    onclick: () => toggleSessions(),
  });
  const sessionSearch = h("input", {
    type: "search",
    placeholder: "Search sessions…",
    "aria-label": "Search sessions",
    oninput: () => drawSessions(),
  });
  const sessionList = h("div.zt-session-list", { role: "listbox", "aria-label": "Sessions" });
  const sessionMenu = h("div.zt-sessions", { hidden: true }, sessionSearch, sessionList);
  panel.slot.append(agentSelect, sessionButton);
  const newSession = panel.addTool("＋", "New session", () => void startSession());
  body.classList.add("zt-chat");
  const asks = h("div.zt-host-asks", { hidden: true });
  body.append(sessionMenu, log, asks, status, form);
  const drawAsks = () => {
    const qs = shell.questions.list();
    asks.hidden = !qs.length;
    asks.replaceChildren(
      ...qs.map((q) =>
        h(
          "div.zt-msg.zt-ask",
          { role: "alertdialog", "aria-label": q.text },
          h("div.zt-ask-text", {}, q.text),
          h(
            "div.zt-row",
            {},
            ...q.options.map((o) =>
              h(
                o.kind === "allow" ? "button.zt-primary" : "button",
                { type: "button", onclick: () => shell.questions.answer(q.id, o.id) },
                o.label,
              ),
            ),
          ),
        ),
      ),
    );
    if (qs.length) log.scrollTop = log.scrollHeight;
  };

  const rows = new Map<string, { el: HTMLElement; drawn: string }>();
  let sessions: SessionInfo[] = [];
  let lastAgent: AgentConnection | null = null;
  let asked = "";
  const seen = new IntersectionObserver(
    (hits) => {
      for (const hit of hits)
        if (hit.isIntersecting) {
          const e = (hit.target as HTMLElement & { entry?: AppEntry }).entry;
          if (e) apps.start(e);
        }
    },
    { root: log },
  );

  const submit = async () => {
    const agent = hub.active,
      text = input.value.trim();
    if (!agent || !text) return;
    input.value = "";
    grow();
    try {
      await agent.send(text);
    } catch (e) {
      showStatus(errorText(e), true);
    }
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void submit();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  });
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(140, input.scrollHeight)}px`;
  };
  input.addEventListener("input", grow);

  function toggleVoice() {
    const voice = hub.active?.voice;
    if (!voice) return;
    if (voice.status === "idle" || voice.status === "error")
      void voice.start().catch((e) => showStatus(errorText(e), true));
    else voice.stop();
  }

  // ---------------------------------------------------------------- sessions

  async function toggleSessions(open = sessionMenu.hidden) {
    sessionMenu.hidden = !open;
    sessionButton.setAttribute("aria-expanded", String(open));
    if (!open) return;
    sessionSearch.value = "";
    drawSessions();
    sessionSearch.focus();
    try {
      sessions = (await hub.active?.sessions?.list()) ?? [];
    } catch (e) {
      showStatus(errorText(e), true);
    }
    drawSessions();
  }

  function drawSessions() {
    const s = hub.active?.sessions,
      q = sessionSearch.value.trim().toLowerCase();
    const shown = sessions.filter(
      (r) => !q || r.title.toLowerCase().includes(q) || r.preview.toLowerCase().includes(q),
    );
    sessionList.replaceChildren(
      ...(shown.length
        ? shown.map((r) =>
            h(
              "button.zt-session",
              {
                type: "button",
                role: "option",
                "aria-selected": String(r.key === s?.current),
                onclick: () => {
                  void toggleSessions(false);
                  void s?.switchTo(r.key).catch((e) => showStatus(errorText(e), true));
                },
              },
              h("span.zt-session-title", {}, r.title),
              h("span.zt-session-when", {}, whenText(r.updatedAt)),
              r.preview ? h("span.zt-session-preview", {}, r.preview) : null,
            ),
          )
        : [h("p.zt-hint", {}, sessions.length ? "No session matches." : "Loading…")]),
    );
  }

  async function startSession() {
    const s = hub.active?.sessions;
    if (!s) return;
    try {
      await s.switchTo(await s.create());
    } catch (e) {
      showStatus(errorText(e), true);
    }
  }

  // ---------------------------------------------------------------- drawing

  let sticky: string | null = null; // an error of our own, shown until the agent's state changes
  function showStatus(text: string, error = false) {
    sticky = error ? text : null;
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle("zt-error", error);
  }

  function draw() {
    const agent = hub.active;
    const agents = hub.list();
    agentSelect.hidden = agents.length < 2;
    const listed = agents.map((a) => a.id).join("\0");
    if (agentSelect.dataset.listed !== listed) {
      // not while it is open for nothing
      agentSelect.dataset.listed = listed;
      agentSelect.replaceChildren(...agents.map((a) => h("option", { value: a.id }, a.name)));
    }
    if (agent) agentSelect.value = agent.id;
    if (agent !== lastAgent) {
      lastAgent = agent;
      sticky = null;
      void toggleSessions(false);
    }
    const s = agent?.sessions;
    sessionButton.hidden = newSession.hidden = !s;
    if (s) {
      const title = sessions.find((r) => r.key === s.current)?.title;
      const label = title ?? "Session";
      if (sessionButton.dataset.label !== label) {
        sessionButton.dataset.label = label;
        sessionButton.replaceChildren(label, h("span.zt-caret", { "aria-hidden": "true" }, "▾"));
      }
      if (!title && agent!.status === "connected" && asked !== `${agent!.id}\0${s.current}`) {
        // its name, once
        asked = `${agent!.id}\0${s.current}`;
        void s
          .list()
          .then((rows) => {
            sessions = rows;
            draw();
          })
          .catch(() => undefined);
      }
    }
    panel.setTitle(agents.length < 2 && agent ? agent.name : "Chat");

    const voice = agent?.voice;
    talk.hidden = !voice;
    if (voice) {
      const on = voice.status !== "idle" && voice.status !== "error";
      talk.classList.toggle("zt-on", on);
      talk.dataset.status = voice.status;
      talk.title = on ? "End the voice call" : "Talk";
      talk.setAttribute("aria-label", talk.title);
      level.style.setProperty("--level", String(voice.inputLevel));
    }
    const streaming = !!agent?.messages.some((m) => m.streaming);
    stop.hidden = !streaming || !agent?.abort;
    const ready = agent?.status === "connected";
    send.disabled = !ready;
    input.disabled = !agent;

    if (!sticky) {
      const voiceLine =
        voice && voice.status !== "idle"
          ? voice.status === "error"
            ? voice.detail
            : VOICE_TEXT[voice.status]
          : "";
      const line = !agent
        ? "No agent is set up."
        : agent.status === "connected"
          ? voiceLine
          : agent.detail || STATUS_TEXT[agent.status];
      status.textContent = line;
      status.hidden = !line;
      status.classList.toggle("zt-error", agent?.status === "error" || voice?.status === "error");
    }
    drawLog(agent);
  }

  function drawLog(agent: AgentConnection | null) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const messages = agent?.messages ?? [];
    const live = new Set<string>(),
      liveApps = new Set<string>();
    let before: Element | null = log.firstElementChild;
    for (const m of messages) {
      const id = `${agent!.id}\0${m.id}`;
      live.add(id);
      let row = rows.get(id);
      if (!row) rows.set(id, (row = { el: h("div.zt-msg"), drawn: "" }));
      const entry = m.app ? apps.entry(agent!, m.app) : null;
      if (entry) liveApps.add(entry.key);
      const sig = JSON.stringify([
        m.role,
        m.text,
        m.streaming,
        m.error,
        m.note,
        m.voice,
        m.app?.id,
        entry ? apps.modeOf(entry) : "",
        m.thought,
        m.tool,
        m.plan,
        m.ask,
        m.images?.length,
      ]);
      if (row.drawn !== sig) {
        row.drawn = sig;
        drawMessage(row.el, m, entry, agent!);
      }
      if (row.el !== before) log.insertBefore(row.el, before);
      else before = before.nextElementSibling;
    }
    for (const [id, row] of rows)
      if (!live.has(id)) {
        row.el.remove();
        rows.delete(id);
      }
    apps.keep(liveApps);
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  function drawMessage(
    el: HTMLElement,
    m: Message,
    entry: AppEntry | null,
    agent: AgentConnection,
  ) {
    const kind = m.thought
      ? " zt-thought"
      : m.tool
        ? " zt-tool"
        : m.plan
          ? " zt-plan"
          : m.ask
            ? " zt-ask"
            : "";
    el.className = `zt-msg zt-${m.role}${kind}${m.note ? " zt-note" : ""}${m.streaming ? " zt-streaming" : ""}${m.app ? " zt-has-app" : ""}`;
    if (m.app) {
      drawApp(el, m, entry);
      return;
    }
    if (m.thought || m.tool || m.plan || m.ask) {
      drawActivity(el, m, agent);
      return;
    }
    const text = h("div.zt-msg-text");
    if (m.role === "assistant" && m.text) text.innerHTML = renderMarkdown(m.text);
    else text.textContent = m.text || (m.streaming ? "…" : "");
    fill(
      el,
      text,
      m.images?.length ? pictures(m.images) : null,
      m.voice ? h("span.zt-msg-tag", { title: "Said aloud" }, "🎙") : null,
      m.error ? h("div.zt-msg-error", {}, m.error) : null,
    );
  }

  function drawApp(el: HTMLElement, m: Message, entry: AppEntry | null) {
    const app = m.app!;
    const from = [app.server, app.tool].filter(Boolean).join(" · ");
    if (!entry) {
      el.replaceChildren(
        h(
          "div.zt-app-card",
          {},
          h("div.zt-app-head", {}, h("span.zt-app-title", {}, app.title)),
          h("p.zt-hint", {}, "This agent can't show apps here."),
        ),
      );
      return;
    }
    const mode = apps.modeOf(entry);
    let card = el.firstElementChild as (HTMLElement & { entry?: AppEntry }) | null;
    let home = entry.home;
    if (!card || card.entry !== entry || !home || !card.contains(home)) {
      home = entry.home = h("div.zt-app-home");
      card = Object.assign(h("div.zt-app-card"), { entry });
      card.append(
        h("div.zt-app-head"),
        home,
        h("p.zt-hint.zt-app-away", {}, "Open in its own window."),
      );
      el.replaceChildren(card);
      if (mode === "inline") entry.view.moveTo(home);
      seen.observe(card);
    }
    card.classList.toggle("zt-away", mode !== "inline");
    fill(
      card.querySelector(".zt-app-head")!,
      h("span.zt-app-title", {}, app.title),
      from ? h("span.zt-app-from", {}, from) : null,
      mode === "inline"
        ? h(
            "button.zt-icon",
            {
              type: "button",
              title: "Open in its own window",
              "aria-label": "Open in its own window",
              onclick: () => apps.show(entry, "pip"),
            },
            "⇱",
          )
        : h(
            "button.zt-icon",
            {
              type: "button",
              title: "Back into the chat",
              "aria-label": "Back into the chat",
              onclick: () => apps.show(entry, "inline"),
            },
            "⇲",
          ),
    );
  }

  apps.onChange = draw;
  let offSessions = () => {};
  const watchSessions = () => {
    // a session was renamed or picked: its name is asked for again
    offSessions();
    offSessions =
      hub.active?.on("sessions", () => {
        asked = "";
        sessions = sessions.filter((r) => r.key !== hub.active?.sessions?.current);
        draw();
      }) ?? (() => {});
  };
  watchSessions();
  drawAsks();
  const offs = [
    shell.questions.events.on("change", drawAsks),
    hub.events.on("update", draw),
    hub.events.on("change", () => {
      watchSessions();
      draw();
    }),
    () => offSessions(),
  ];
  draw();
  return () => {
    offs.forEach((off) => off());
    seen.disconnect();
    apps.onChange = () => {};
    apps.keep(new Set());
  };
}

/** pictures in a message: data: URLs of images only, so nothing loads from elsewhere */
function pictures(srcs: string[]) {
  return h(
    "div.zt-msg-images",
    {},
    ...srcs
      .filter((s) => /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(s))
      .map((src) => h("img", { src, alt: "A picture", loading: "lazy" })),
  );
}

/** what the agent does besides talking: its thinking, its tool calls, its plan, its questions */
function drawActivity(el: HTMLElement, m: Message, agent: AgentConnection) {
  // a fold the user opened stays open while it updates
  const wasOpen = el.querySelector("details")?.open ?? false;
  if (m.thought) {
    el.replaceChildren(
      h(
        "details",
        { open: wasOpen },
        h("summary", {}, m.streaming ? "Thinking…" : "Thought"),
        h("div.zt-msg-text", {}, m.text),
      ),
    );
    return;
  }
  if (m.tool) {
    const t = m.tool;
    el.dataset.status = t.status;
    const detail = [
      t.paths?.length ? h("div.zt-tool-paths", {}, t.paths.join("\n")) : null,
      t.input ? h("pre.zt-tool-input", {}, t.input) : null,
      t.output ? h("pre.zt-tool-output", {}, t.output) : null,
      t.images?.length ? pictures(t.images) : null,
    ].filter(Boolean) as HTMLElement[];
    const head = [
      h("span.zt-tool-mark", { "aria-hidden": "true" }, TOOL_MARK[t.status]),
      h("span.zt-tool-title", {}, t.title),
      t.kind && t.kind !== "other" ? h("span.zt-tool-kind", {}, t.kind) : null,
      h("span.zt-sr", {}, ` (${TOOL_STATUS[t.status]})`),
    ];
    el.replaceChildren(
      detail.length
        ? h("details", { open: wasOpen }, h("summary", {}, ...head), ...detail)
        : h("div.zt-tool-head", {}, ...head),
    );
    return;
  }
  if (m.plan) {
    el.replaceChildren(
      h("div.zt-plan-title", {}, "Plan"),
      h(
        "ol",
        {},
        ...m.plan.map((step) =>
          h(
            "li",
            { "data-status": step.status },
            h("span.zt-plan-mark", { "aria-hidden": "true" }, PLAN_MARK[step.status]),
            h("span", {}, step.text),
            h("span.zt-sr", {}, ` (${step.status})`),
          ),
        ),
      ),
    );
    return;
  }
  const q = m.ask!;
  const answered = q.answer !== undefined;
  el.replaceChildren(
    h("div.zt-ask-text", {}, q.text),
    answered
      ? h(
          "div.zt-ask-answer",
          {},
          q.answer ? (q.options.find((o) => o.id === q.answer)?.label ?? q.answer) : "Dismissed",
        )
      : h(
          "div.zt-row",
          {},
          ...q.options.map((o) =>
            h(
              o.kind === "allow" ? "button.zt-primary" : "button",
              { type: "button", onclick: () => agent.answer?.(m.id, o.id) },
              o.label,
            ),
          ),
        ),
  );
}

const TOOL_MARK = { pending: "◌", running: "◐", done: "✓", failed: "✕" } as const;
const TOOL_STATUS = {
  pending: "waiting",
  running: "running",
  done: "done",
  failed: "failed",
} as const;
const PLAN_MARK = { pending: "○", running: "◐", done: "✓" } as const;

const STATUS_TEXT = {
  disconnected: "Not connected.",
  connecting: "Connecting…",
  connected: "",
  attention: "Needs attention.",
  error: "Connection failed.",
} as const;
const VOICE_TEXT = {
  idle: "",
  connecting: "Starting the call…",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
  error: "",
} as const;

/** "just now", "5 min ago", "3 h ago", "yesterday", "Sep 12" */
export function whenText(ms: number, now = Date.now()) {
  if (!ms) return "";
  const s = (now - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const d = new Date(ms),
    today = new Date(now);
  if (d.toDateString() === today.toDateString()) return `${Math.floor(s / 3600)} h ago`;
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return "yesterday";
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  });
}

// ---------------------------------------------------------------- the settings panel

function mountSettings({ body }: PanelContext, shell: Shell) {
  const hub = shell.agents;
  let cleanups: (() => void)[] = [];
  const draw = () => {
    cleanups.forEach((fn) => fn());
    cleanups = [];
    const agents = hub.list();
    body.classList.add("zt-settings");
    body.replaceChildren(
      appearance(shell),
      screenSettings(shell),
      ...shell.settings.list().map((s) => {
        const slot = h("div.zt-settings-body");
        const cleanup = s.mount(slot);
        if (cleanup) cleanups.push(cleanup);
        return h("section", { "data-settings": s.id }, h("h3", {}, s.title), slot);
      }),
      ...(agents.length
        ? agents.map((a) => {
            const section = h(
              "section",
              {},
              h(
                "h3",
                {},
                a.name,
                a === hub.active
                  ? h("span.zt-badge", {}, "Active")
                  : h("button", { type: "button", onclick: () => hub.activate(a.id) }, "Use"),
              ),
            );
            const slot = h("div.zt-settings-body");
            section.append(slot);
            const cleanup = a.settings?.(slot);
            if (cleanup) cleanups.push(cleanup);
            if (!a.settings) slot.append(h("p.zt-hint", {}, "Nothing to set."));
            return section;
          })
        : [h("p.zt-hint", {}, "No agent is set up.")]),
    );
  };
  draw();
  const off = hub.events.on("change", draw),
    offTheme = shell.themes.events.on("change", draw),
    offScreen = [
      shell.screen.events.on("sharing", draw),
      shell.screen.events.on("policy", draw),
      shell.settings.events.on("change", draw),
    ];
  return () => {
    off();
    offTheme();
    offScreen.forEach((f) => f());
    cleanups.forEach((fn) => fn());
  };
}

/** Settings: whether the agent may take screenshots, and sharing the tab for them */
function screenSettings(shell: Shell): HTMLElement {
  const screen = shell.screen;
  const policy = h(
    "select",
    {
      "aria-label": "Screenshots for the agent",
      onchange: () => screen.setPolicy(policy.value as "ask" | "allow" | "never"),
    },
    ...(
      [
        ["ask", "Ask me each time"],
        ["allow", "Allow"],
        ["never", "Never"],
      ] as const
    ).map(([v, label]) => h("option", { value: v, selected: screen.policy === v }, label)),
  );
  const error = h("p.zt-error", { hidden: true });
  const share = screen.canShare
    ? h(
        "button",
        {
          type: "button",
          onclick: () => {
            if (screen.sharing) screen.stopSharing();
            else
              void screen.shareTab().catch((e) => {
                error.textContent = errorText(e);
                error.hidden = false;
              });
          },
        },
        screen.sharing ? "Stop sharing the tab" : "Share this tab",
      )
    : null;
  return h(
    "section.zt-screen",
    {},
    h("h3", {}, "Screen"),
    h("label", {}, "The agent may take screenshots", policy),
    share ? h("div.zt-row", {}, share) : null,
    error,
    h(
      "p.zt-hint",
      {},
      screen.sharing
        ? "This tab is shared: screenshots show apps and widgets too."
        : "Without the tab shared, apps and widgets show blank in screenshots. Sharing lasts until you stop it or close the page.",
    ),
  );
}

/** Settings: the theme in use, and a VS Code theme file to add */
function appearance(shell: Shell): HTMLElement {
  const themes = shell.themes,
    chosen = themes.list().find((t) => t.id === themes.selected);
  const select = h(
    "select.zt-theme-select",
    { "aria-label": "Theme", onchange: () => themes.use(select.value) },
    ...themes
      .list()
      .map((t) =>
        h(
          "option",
          { value: t.id, selected: t.id === themes.selected },
          t.scheme === "auto" ? `${t.name} (dark or light)` : t.name,
        ),
      ),
  );
  const error = h("p.zt-error", { hidden: true });
  const file = h("input", {
    type: "file",
    accept: ".json,.jsonc,application/json",
    hidden: true,
    onchange: async () => {
      const f = file.files?.[0];
      file.value = "";
      if (!f) return;
      try {
        if (f.size > 2_000_000) throw new Error("That file is too big to be a theme.");
        themes.load(await f.text(), f.name);
      } catch (e) {
        error.textContent = errorText(e);
        error.hidden = false;
      }
    },
  });
  return h(
    "section.zt-appearance",
    {},
    h("h3", {}, "Appearance"),
    h(
      "div.zt-row",
      {},
      select,
      h("button", { type: "button", onclick: () => file.click() }, "Load a theme…"),
      chosen?.mine
        ? h(
            "button",
            {
              type: "button",
              title: `Forget ${chosen.name}`,
              onclick: () => themes.remove(chosen.id),
            },
            "Remove",
          )
        : null,
    ),
    file,
    error,
    h("p.zt-hint", {}, "Any VS Code colour theme file (.json) works."),
  );
}
