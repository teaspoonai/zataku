// Voice-call captions merged into conversation entries, the way OpenClaw's Control UI does it,
// for relay transcripts, which carry no item ids: {role, text, final}.
//   * assistant: non-final text is a fragment appended verbatim; a final replaces the entry when
//     it restates what streamed (starts with it, or looks like a rewrite), else it is appended.
//   * user: whole-text updates replace, whitespace-led text appends, overlaps are joined; a final
//     that differs after the entry closed starts a new entry.
// A provider may close an open assistant entry with a final carrying exactly its text before the
// user speaks or a new utterance starts, so entries end where it says.

export interface VoiceEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  isStreaming: boolean;
}
export interface VoiceState {
  entries: VoiceEntry[];
  nextEntryId: number;
  userEntryId: string | null;
  userEntryAwaitingFinal: boolean;
  userEntryAwaitingFinalStartedAtMs: number | null;
  assistantEntryId: string | null;
}
export interface VoiceTranscript {
  role: "user" | "assistant";
  text: string;
  final: boolean;
  nowMs?: number;
}

const MAX_ENTRIES = 60;
const MAX_ENTRY_CHARS = 8_000;
const USER_FINAL_REWRITE_GRACE_MS = 1_500;

export function createVoiceState(): VoiceState {
  return {
    entries: [],
    nextEntryId: 1,
    userEntryId: null,
    userEntryAwaitingFinal: false,
    userEntryAwaitingFinalStartedAtMs: null,
    assistantEntryId: null,
  };
}

export function updateVoice(state: VoiceState, update: VoiceTranscript): VoiceState {
  const text = update.text;
  if (update.final ? text.trim() === "" : text === "") return state;
  const nowMs = update.nowMs ?? Date.now();
  if (update.role === "assistant") {
    const prepared = finish(state, "user", nowMs);
    return upsert(prepared, "assistant", prepared.assistantEntryId, text, update.final, nowMs);
  }
  const entryId = state.userEntryId;
  const startNew =
    entryId !== null && shouldStartNewUserEntry(state, entryId, text, update.final, nowMs);
  const assistantClosed = entryId === null || startNew ? finish(state, "assistant", nowMs) : state;
  const next =
    startNew && entryId !== null
      ? {
          ...finish(assistantClosed, "user", nowMs),
          userEntryId: null,
          userEntryAwaitingFinal: false,
          userEntryAwaitingFinalStartedAtMs: null,
        }
      : assistantClosed;
  return upsert(next, "user", startNew ? null : entryId, text, update.final, nowMs);
}

/** the call ended: nothing is streaming any more */
export function closeVoice(state: VoiceState): VoiceState {
  return {
    ...state,
    entries: state.entries.map((e) => (e.isStreaming ? { ...e, isStreaming: false } : e)),
    userEntryId: null,
    assistantEntryId: null,
  };
}

function upsert(
  state: VoiceState,
  role: VoiceEntry["role"],
  entryId: string | null,
  text: string,
  isFinal: boolean,
  _nowMs: number,
): VoiceState {
  const i = entryId === null ? -1 : state.entries.findIndex((e) => e.id === entryId);
  if (i === -1) {
    const id = `rt-${state.nextEntryId}`;
    const entries = [
      ...state.entries,
      { id, role, text: bound(text.trimStart()), isStreaming: !isFinal },
    ].slice(-MAX_ENTRIES);
    return remember({ ...state, entries, nextEntryId: state.nextEntryId + 1 }, role, id, isFinal);
  }
  const entry = state.entries[i]!;
  const merged = bound(
    role === "assistant"
      ? mergeAssistant(entry.text, text, isFinal)
      : mergeUser(entry.text, text, isFinal),
  );
  const entries =
    entry.text === merged && entry.isStreaming === !isFinal
      ? state.entries
      : state.entries.map((e, j) => (j === i ? { ...e, text: merged, isStreaming: !isFinal } : e));
  return remember({ ...state, entries }, role, entry.id, isFinal);
}

function remember(
  state: VoiceState,
  role: VoiceEntry["role"],
  entryId: string,
  isFinal: boolean,
): VoiceState {
  if (role === "user")
    return {
      ...state,
      userEntryId: isFinal ? null : entryId,
      userEntryAwaitingFinal: false,
      userEntryAwaitingFinalStartedAtMs: null,
    };
  return { ...state, assistantEntryId: isFinal ? null : entryId };
}

function finish(state: VoiceState, role: VoiceEntry["role"], nowMs: number): VoiceState {
  const entryId = role === "user" ? state.userEntryId : state.assistantEntryId;
  if (entryId === null) return state;
  const entries = state.entries.map((e) =>
    e.id === entryId && e.isStreaming ? { ...e, isStreaming: false } : e,
  );
  if (role === "user")
    return {
      ...state,
      entries,
      userEntryAwaitingFinal: true,
      userEntryAwaitingFinalStartedAtMs: nowMs,
    };
  return { ...state, entries, assistantEntryId: null };
}

function shouldStartNewUserEntry(
  state: VoiceState,
  entryId: string,
  incoming: string,
  isFinal: boolean,
  nowMs: number,
) {
  const entry = state.entries.find((e) => e.id === entryId);
  if (!entry || entry.isStreaming) return false;
  const existing = entry.text;
  if (existing.trim() === "" || incoming.trim() === "") return false;
  if (incoming[0] && /\s/.test(incoming[0])) return false;
  if (incoming === existing || incoming.startsWith(existing) || existing.endsWith(incoming))
    return false;
  if (isFinal && state.userEntryAwaitingFinal) {
    const elapsed =
      state.userEntryAwaitingFinalStartedAtMs === null
        ? Infinity
        : nowMs - state.userEntryAwaitingFinalStartedAtMs;
    if (elapsed <= USER_FINAL_REWRITE_GRACE_MS && looksLikeReplacement(existing, incoming))
      return false;
  }
  return true;
}

// assistant captions are verbatim fragment streams: never add characters between fragments
function mergeAssistant(existing: string, incoming: string, isFinal: boolean) {
  if (existing.trim() === "") return incoming.trimStart();
  if (!isFinal) return existing + incoming;
  if (incoming === existing || incoming.startsWith(existing)) return incoming;
  if (looksLikeReplacement(existing, incoming)) return incoming;
  return existing + incoming;
}

function mergeUser(existing: string, incoming: string, isFinal: boolean) {
  if (existing.trim() === "") return incoming.trimStart();
  if (incoming === "") return existing;
  if (incoming === existing || existing.endsWith(incoming)) return existing;
  if (incoming.startsWith(existing)) return incoming;
  if (incoming[0] && /\s/.test(incoming[0])) return existing + incoming;
  if (isFinal && looksLikeReplacement(existing, incoming)) return incoming;
  const overlap = textOverlap(existing, incoming);
  const suffix = overlap > 0 ? incoming.slice(overlap) : incoming;
  if (suffix === "") return existing;
  return existing + (overlap > 0 || !insertSpace(existing, suffix) ? "" : " ") + suffix;
}

function bound(text: string) {
  return text.length <= MAX_ENTRY_CHARS
    ? text
    : `${text.slice(0, 256)}\n…\n${text.slice(-(MAX_ENTRY_CHARS - 259))}`;
}

function looksLikeReplacement(existing: string, incoming: string) {
  const a = words(existing),
    b = words(incoming);
  if (!a.length || !b.length || a[0] !== b[0]) return false;
  if (a.length > 1 && b.length > 1 && a[1] === b[1]) return true;
  const x = norm(existing),
    y = norm(incoming);
  let p = 0;
  while (p < Math.min(x.length, y.length) && x[p] === y[p]) p++;
  return p >= 6 && p / Math.max(1, Math.min(x.length, y.length)) >= 0.45;
}
const words = (v: string) => [...v.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((m) => m[0]);
const norm = (v: string) => v.toLowerCase().replace(/\s+/g, " ").trim();

function textOverlap(base: string, next: string) {
  const a = base.toLowerCase(),
    b = next.toLowerCase();
  for (let n = Math.min(a.length, b.length); n >= 3; n--) if (a.endsWith(b.slice(0, n))) return n;
  return 0;
}

function insertSpace(base: string, next: string) {
  const last = base.at(-1),
    first = next[0];
  if (!last || !first || /\s/.test(last) || /\s/.test(first)) return false;
  return /[\p{L}\p{N}.!?,:;)\]}"'’”]/u.test(last) && /[\p{L}\p{N}]/u.test(first);
}
