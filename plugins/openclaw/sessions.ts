import type { GatewayClient, GatewayEvent } from "./gateway";
import { canonicalKey, sameSession } from "./chat";

// The agent's sessions, listed, named and created as the Control UI's chat does it:
//   -> sessions.list {includeGlobal, includeUnknown, configuredAgentsOnly, limit, offset?,
//        includeDerivedTitles, includeLastMessage}      <- {sessions: rows, hasMore, nextOffset}
//   -> sessions.create {agentId, parentSessionKey, emitCommandHooks:true, succeedsParent:false}
//        <- {key}: a new conversation beside the old one, which stays listed
//   -> sessions.subscribe {}   <- event sessions.changed {session?: row, key?, sessionKey?, ...}
// Shown, as in its session menu: the active sessions that aren't global, cron, subagent,
// spawned or system-made (probes). A new (dashboard) session is titled by the gateway from
// its first message a moment later; sessions.changed brings the title.
// Searching is left to the caller, over the titles and last messages listed: the gateway's
// `search` matches names, keys and models, not the titles derived from a first message, which
// most sessions go by.

export interface SessionRow {
  key: string;
  title: string;
  /** the last message, one line */
  preview: string;
  updatedAt: number;
}

const PAGE = 200;

export async function listSessions(
  gw: GatewayClient,
  opts: { offset?: number; current?: string } = {},
) {
  const res = await gw.request<{
    sessions?: Record<string, any>[];
    hasMore?: boolean;
    nextOffset?: number;
  }>("sessions.list", {
    includeGlobal: true,
    includeUnknown: true,
    configuredAgentsOnly: true,
    limit: PAGE,
    includeDerivedTitles: true,
    includeLastMessage: true,
    ...(opts.offset ? { offset: opts.offset } : {}),
  });
  const rows: SessionRow[] = (res?.sessions ?? [])
    .filter(
      (r) =>
        typeof r.key === "string" &&
        r.key &&
        ((opts.current && sameSession(r.key, opts.current)) || visible(r)),
    )
    .map((r) => ({
      key: r.key,
      title: sessionTitle(r.key, r),
      preview: String(r.lastMessagePreview ?? "")
        .replace(/\s+/g, " ")
        .trim(),
      updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    }));
  return {
    rows,
    nextOffset: res?.hasMore && typeof res.nextOffset === "number" ? res.nextOffset : null,
  };
}

/** a new session beside `parentKey` (the Control UI's "new session" in the chat pane) */
export async function createSession(gw: GatewayClient, parentKey: string): Promise<string> {
  const parent = canonicalKey(parentKey);
  const agentId = /^agent:([^:]+):/.exec(parent)?.[1] ?? "main";
  const res = await gw.request<{ key?: string }>("sessions.create", {
    agentId,
    parentSessionKey: parent,
    emitCommandHooks: true,
    succeedsParent: false,
  });
  if (typeof res?.key !== "string" || !res.key) throw new Error("sessions.create returned no key");
  return res.key;
}

/** a session's new title from a sessions.changed event, if it names one */
export function changedTitle(e: GatewayEvent): { key: string; title: string } | null {
  if (e.event !== "sessions.changed") return null;
  const p = e.payload as Record<string, any> | undefined;
  const row = (p?.session && typeof p.session === "object" ? p.session : p) as
    Record<string, any> | undefined;
  const key = row?.key ?? p?.sessionKey;
  if (
    typeof key !== "string" ||
    !key ||
    !["label", "displayName", "derivedTitle"].some(
      (f) => typeof row?.[f] === "string" && row[f].trim(),
    )
  )
    return null;
  return { key, title: sessionTitle(key, row!) };
}

/** its name: label, display name (a dashboard session's generated title), the title derived
 *  from its first message, else from the key. The main session reads "Main session" unless
 *  named (the Control UI would show its first message there). */
export function sessionTitle(
  key: string,
  r: { label?: string; displayName?: string; derivedTitle?: string; isMain?: boolean } = {},
) {
  const named = [r.label, r.displayName]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .find((s) => s && s !== key);
  if (named) return named;
  if (r.isMain || sameSession(key, "main")) return "Main session";
  const derived = typeof r.derivedTitle === "string" ? r.derivedTitle.trim() : "";
  return derived && derived !== key ? derived : keyName(key);
}

function visible(r: Record<string, any>) {
  if (r.archived === true || r.kind === "global" || r.kind === "unknown" || r.spawnedBy)
    return false;
  const rest =
    /^agent:[^:]+:(.*)$/.exec(String(r.key).toLowerCase())?.[1] ?? String(r.key).toLowerCase();
  if (rest.startsWith("cron:") || rest.startsWith("subagent:")) return false;
  return !systemMade(r);
}

/** machine-made rows (probes, internal runs), from their recorded provenance only */
function systemMade(r: Record<string, any>) {
  if (r.createdActor?.type === "system") return true;
  if (r.createdVia !== "run" && r.createdVia !== "internal") return false;
  if (r.createdActor?.type === "human") return false;
  return ![r.label, r.displayName, r.subject].some((s) => typeof s === "string" && s.trim());
}

const CHANNELS: Record<string, string> = { whatsapp: "WhatsApp", imessage: "iMessage", ios: "iOS" };
const channelName = (c: string) => CHANNELS[c] ?? c.charAt(0).toUpperCase() + c.slice(1);
const shortIds = (s: string) =>
  s.replace(
    /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,}/gi,
    (m) => `…${m.slice(-4)}`,
  );

/** a name from the key alone (the Control UI's fallbacks) */
function keyName(key: string) {
  if (/^agent:[^:]+:dashboard:/.test(key)) return "New session"; // titled by the gateway shortly
  const direct = /^agent:[^:]+:([^:]+)(?::[^:]+)?:(?:direct|dm):(.+)$/.exec(key);
  if (direct) return `${channelName(direct[1]!)} · ${shortIds(direct[2]!)}`;
  const group = /^agent:[^:]+:([^:]+):group:/.exec(key);
  if (group) return `${channelName(group[1]!)} group`;
  const rest = /^agent:[^:]+:(?:explicit:)?(.+)$/.exec(key)?.[1];
  return shortIds(rest ?? key);
}
