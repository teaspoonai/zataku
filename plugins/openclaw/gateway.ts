import { getPublicKeyAsync, signAsync, utils } from "@noble/ed25519";

// OpenClaw gateway client: the WebSocket JSON-RPC the Control UI speaks (OpenClaw 2026.9,
// protocol 4). The app is a browser operator client like the Control
// UI, identified as "webchat-ui" in webchat mode.
//
//   <- {type:"event", event:"connect.challenge", payload:{nonce, ts}}        (on open)
//   -> {type:"req", id, method:"connect", params:{minProtocol, maxProtocol, client, role,
//        scopes, caps, auth:{token | deviceToken}, device:{id, publicKey, signature, signedAt,
//        nonce}, userAgent, locale}}
//   <- {type:"res", id, ok, payload:hello-ok {auth:{deviceToken, scopes}, policy:{tickIntervalMs}}}
//   then requests {type:"req", id, method, params} -> {type:"res", id, ok, payload | error}
//   and events {type:"event", event, payload, seq}.
//
// The device is an Ed25519 key kept in localStorage: its id is the hex SHA-256 of the raw public
// key, and it signs "v2|deviceId|clientId|mode|role|scopes|signedAt|token|nonce" against the
// challenge. A new browser device must be approved once on the gateway host
// (`openclaw devices approve <requestId>`); after that the gateway hands out a device token, so
// the gateway token isn't needed again.
// A connect error that retrying can't fix (no credential, a wrong or revoked token, a scope the
// device lacks) stops the reconnecting, as the Control UI's reconnect policy does
// : the user has to paste a token or approve
// the device again. A revoked device token is forgotten (as the Control UI does). Pairing isn't
// among them here: while it waits for the approval the app keeps asking, and connects the
// moment it is given.

const PROTOCOL = 4;
const CLIENT = {
  id: "webchat-ui",
  displayName: "Zataku",
  version: "zataku",
  mode: "webchat",
} as const;
const ROLE = "operator";
// chat, history and Talk need read + write; system events (context notes) need admin, as the
// Control UI has. A browser approved with fewer scopes is asked to approve again once.
const SCOPES = ["operator.admin", "operator.read", "operator.write"];
const CAPS: string[] = [];
const CHALLENGE_WAIT_MS = 2000;
/** connect-error detail codes (error.details.code) that pause reconnecting, with what to do */
const NEEDS_USER: Record<string, string> = {
  AUTH_TOKEN_MISSING:
    "this browser has no saved sign-in for the gateway: paste the gateway token in Settings and press Connect",
  AUTH_TOKEN_MISMATCH:
    "the gateway token is wrong: paste the current one in Settings and press Connect",
  AUTH_DEVICE_TOKEN_MISMATCH:
    "this browser's sign-in was revoked on the gateway: paste the gateway token in Settings and press Connect",
  AUTH_SCOPE_MISMATCH:
    "this browser isn't approved for the scopes this app asks for: paste the gateway token in Settings and press Connect to ask again",
  AUTH_RATE_LIMITED: "too many failed sign-ins: wait a minute, then press Connect",
  AUTH_BOOTSTRAP_TOKEN_INVALID:
    "the setup token is invalid: paste the gateway token in Settings and press Connect",
  AUTH_PASSWORD_MISSING: "the gateway wants a password, which this app doesn't support",
  AUTH_PASSWORD_MISMATCH: "the gateway wants a password, which this app doesn't support",
  AUTH_IDENTITY_HEADER_REQUIRED:
    "the gateway wants a signed-in proxy identity, which this app can't give",
  AUTH_VERIFIED_USER_REQUIRED: "the gateway wants a verified user, which this app can't give",
  DEVICE_IDENTITY_REQUIRED:
    "the gateway needs this browser's device identity (is storage blocked?)",
  CONTROL_UI_DEVICE_IDENTITY_REQUIRED:
    "the gateway needs this browser's device identity (is storage blocked?)",
  PROTOCOL_MISMATCH: "this OpenClaw speaks another protocol version than this app (4)",
};
const REQUEST_TIMEOUT_MS = 30_000;
const RECONNECT = { initialMs: 800, multiplier: 1.7, maxMs: 15_000 };

const DEVICE_KEY = "zataku.openclaw.device";
const DEVICE_TOKENS_KEY = "zataku.openclaw.deviceTokens";

export type GatewayStatus = "disconnected" | "connecting" | "connected" | "pairing" | "error";
export interface GatewayEvent {
  event: string;
  payload?: unknown;
  seq?: number;
}
interface ErrorShape {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
}

export class GatewayRequestError extends Error {
  constructor(readonly shape: ErrorShape) {
    super(shape.message || shape.code || "gateway request failed");
    this.name = "GatewayRequestError";
  }
  get code() {
    return this.shape.code;
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: number;
  cleanup?: () => void;
}

export class GatewayClient {
  status: GatewayStatus = "disconnected";
  detail = "";
  /** the gateway's hello: server version, granted scopes, policy */
  hello: Record<string, any> | null = null;
  onStatus: (status: GatewayStatus, detail: string) => void = () => {};

  private url = "";
  private token = "";
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private listeners = new Set<(e: GatewayEvent) => void>();
  private wanted = false;
  private generation = 0;
  private backoff = RECONNECT.initialMs;
  private retryTimer = 0;
  private tickTimer = 0;
  private lastInbound = 0;

  get connected() {
    return this.status === "connected";
  }
  get gatewayUrl() {
    return this.url;
  }
  /** stopped on an error only the user can fix (see NEEDS_USER): Connect starts again */
  get stopped() {
    return !this.wanted && this.status === "error";
  }

  /** connect (and keep reconnecting) to `url` with the gateway token, if any: without one the
   *  device token from an earlier approval is used */
  connect(url: string, token = "") {
    this.url = url.trim();
    this.token = token.trim();
    this.wanted = true;
    this.backoff = RECONNECT.initialMs;
    this.open();
  }

  disconnect() {
    this.wanted = false;
    this.generation++;
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.tickTimer);
    this.failPending(new Error("disconnected"));
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* closing anyway */
    }
    this.setStatus("disconnected", "");
  }

  /** listen to gateway events; returns the unsubscribe */
  addEventListener(cb: (e: GatewayEvent) => void) {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const ws = this.ws;
    if (
      !ws ||
      ws.readyState !== WebSocket.OPEN ||
      (method !== "connect" && this.status !== "connected")
    ) {
      return Promise.reject(new Error("not connected to the OpenClaw gateway"));
    }
    if (opts.signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(
        () => this.settle(id, undefined, new Error(`${method} timed out`)),
        opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      const onAbort = () => this.settle(id, undefined, new DOMException("aborted", "AbortError"));
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        cleanup: () => opts.signal?.removeEventListener("abort", onAbort),
      });
      ws.send(
        JSON.stringify({ type: "req", id, method, ...(params === undefined ? {} : { params }) }),
      );
    });
  }

  // ---------------------------------------------------------------- connection

  private open() {
    const gen = ++this.generation;
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.tickTimer);
    this.failPending(new Error("reconnecting"));
    try {
      this.ws?.close();
    } catch {
      /* replaced */
    }
    this.hello = null;
    this.setStatus("connecting", this.url);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.fail(gen, (e as Error).message);
      return;
    }
    this.ws = ws;
    let challenge: { nonce: string; ts: number } | null = null;
    let handshaking = false;
    const handshake = () => {
      if (handshaking || gen !== this.generation) return;
      handshaking = true;
      void this.sendConnect(gen, challenge).catch((e) => this.fail(gen, errorText(e), e));
    };
    ws.onopen = () => {
      window.setTimeout(handshake, CHALLENGE_WAIT_MS);
    };
    ws.onmessage = (m) => {
      if (gen !== this.generation) return;
      this.lastInbound = Date.now();
      let frame: any;
      try {
        frame = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (frame?.type === "res")
        this.settle(
          frame.id,
          frame.ok ? frame.payload : undefined,
          frame.ok ? undefined : new GatewayRequestError(frame.error ?? {}),
        );
      else if (frame?.type === "event") {
        if (frame.event === "connect.challenge" && !handshaking) {
          challenge = { nonce: String(frame.payload?.nonce ?? ""), ts: Number(frame.payload?.ts) };
          handshake();
          return;
        }
        for (const cb of Array.from(this.listeners)) {
          try {
            cb({ event: frame.event, payload: frame.payload, seq: frame.seq });
          } catch (e) {
            console.error("[openclaw] event handler", e);
          }
        }
      }
    };
    ws.onclose = (e) => {
      if (gen !== this.generation) return;
      this.ws = null;
      this.failPending(new Error("connection closed"));
      if (this.status === "connected" || this.status === "connecting")
        this.fail(gen, e.reason || `connection closed (${e.code})`);
      else this.scheduleRetry(gen);
    };
  }

  private async sendConnect(gen: number, challenge: { nonce: string; ts: number } | null) {
    const identity = await loadOrCreateDevice();
    const stored = loadDeviceToken(this.url, identity.deviceId);
    const auth: Record<string, string> = this.token
      ? { token: this.token }
      : stored
        ? { deviceToken: stored }
        : {};
    const signedAt = challenge && Number.isFinite(challenge.ts) ? challenge.ts : Date.now();
    const nonce = challenge?.nonce ?? "";
    const payload = [
      "v2",
      identity.deviceId,
      CLIENT.id,
      CLIENT.mode,
      ROLE,
      SCOPES.join(","),
      String(signedAt),
      auth.token ?? auth.deviceToken ?? "",
      nonce,
    ].join("|");
    const signature = b64url(
      await signAsync(new TextEncoder().encode(payload), unb64url(identity.privateKey)),
    );
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    const hello = await this.request<Record<string, any>>(
      "connect",
      {
        minProtocol: PROTOCOL,
        maxProtocol: PROTOCOL,
        client: {
          ...CLIENT,
          platform: navigator.platform || "web",
          instanceId: instanceId(),
          ...(timeZone ? { timeZone } : {}),
        },
        role: ROLE,
        scopes: SCOPES,
        caps: CAPS,
        auth,
        device: {
          id: identity.deviceId,
          publicKey: identity.publicKey,
          signature,
          signedAt,
          nonce,
        },
        userAgent: navigator.userAgent,
        locale: navigator.language,
      },
      { timeoutMs: 15_000 },
    );
    if (gen !== this.generation) return;
    this.hello = hello;
    if (hello?.auth?.deviceToken)
      saveDeviceToken(this.url, identity.deviceId, hello.auth.deviceToken);
    this.backoff = RECONNECT.initialMs;
    const tick = Number(hello?.policy?.tickIntervalMs) || 0;
    if (tick > 0) {
      // silence for two ticks: the link is dead
      this.tickTimer = window.setInterval(() => {
        if (Date.now() - this.lastInbound > 2 * tick + 1000)
          this.fail(gen, "gateway stopped ticking");
      }, tick);
    }
    this.setStatus("connected", String(hello?.server?.version ?? ""));
  }

  private fail(gen: number, detail: string, error?: unknown) {
    if (gen !== this.generation) return;
    const shape = error instanceof GatewayRequestError ? error.shape : undefined;
    const requestId = shape?.details?.requestId;
    const code = typeof shape?.details?.code === "string" ? shape.details.code : "";
    try {
      this.ws?.close();
    } catch {
      /* going */
    }
    this.ws = null;
    if (code in NEEDS_USER) {
      // retrying can't help
      if (code === "AUTH_DEVICE_TOKEN_MISMATCH") forgetDeviceToken(this.url);
      this.wanted = false;
      window.clearInterval(this.tickTimer);
      this.setStatus("error", NEEDS_USER[code]!);
      return;
    }
    if (shape?.code === "NOT_PAIRED" || /not.?paired|pairing required/i.test(detail)) {
      this.setStatus(
        "pairing",
        requestId
          ? `approve this browser on the gateway host: openclaw devices approve ${requestId}`
          : detail,
      );
    } else {
      this.setStatus("error", detail);
    }
    this.scheduleRetry(gen);
  }

  private scheduleRetry(gen: number) {
    window.clearInterval(this.tickTimer);
    if (!this.wanted || gen !== this.generation) return;
    const wait = this.status === "pairing" ? Math.max(this.backoff, 5000) : this.backoff;
    this.backoff = Math.min(RECONNECT.maxMs, this.backoff * RECONNECT.multiplier);
    this.retryTimer = window.setTimeout(() => {
      if (this.wanted && gen === this.generation) this.open();
    }, wait);
  }

  private settle(id: string, value: unknown, error?: unknown) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    window.clearTimeout(p.timer);
    p.cleanup?.();
    if (error) p.reject(error);
    else p.resolve(value);
  }

  private failPending(error: Error) {
    for (const id of Array.from(this.pending.keys())) this.settle(id, undefined, error);
  }

  private setStatus(status: GatewayStatus, detail: string) {
    this.status = status;
    this.detail = detail;
    this.onStatus(status, detail);
  }
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
}

// ---------------------------------------------------------------- device identity

interface Device {
  deviceId: string;
  publicKey: string;
  privateKey: string;
}
let sessionDevice: Device | null = null; // storage blocked: one device per page lifetime

async function loadOrCreateDevice(): Promise<Device> {
  try {
    const raw = localStorage.getItem(DEVICE_KEY);
    const d = raw ? JSON.parse(raw) : null;
    if (d?.version === 1 && d.deviceId && d.publicKey && d.privateKey) return d;
  } catch {
    /* replaced below */
  }
  if (sessionDevice) return sessionDevice;
  const privateKey = utils.randomSecretKey();
  const publicKey = await getPublicKeyAsync(privateKey);
  const deviceId = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey.slice().buffer)),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  sessionDevice = { deviceId, publicKey: b64url(publicKey), privateKey: b64url(privateKey) };
  try {
    localStorage.setItem(
      DEVICE_KEY,
      JSON.stringify({ version: 1, ...sessionDevice, createdAtMs: Date.now() }),
    );
  } catch {
    /* in memory */
  }
  return sessionDevice;
}

function loadDeviceToken(url: string, deviceId: string): string | null {
  try {
    const all = JSON.parse(localStorage.getItem(DEVICE_TOKENS_KEY) || "{}");
    const t = all[url];
    return t?.deviceId === deviceId && typeof t.token === "string" ? t.token : null;
  } catch {
    return null;
  }
}

function forgetDeviceToken(url: string) {
  try {
    const all = JSON.parse(localStorage.getItem(DEVICE_TOKENS_KEY) || "{}");
    delete all[url];
    localStorage.setItem(DEVICE_TOKENS_KEY, JSON.stringify(all));
  } catch {
    /* nothing kept */
  }
}

function saveDeviceToken(url: string, deviceId: string, token: string) {
  try {
    const all = JSON.parse(localStorage.getItem(DEVICE_TOKENS_KEY) || "{}");
    all[url] = { deviceId, token };
    localStorage.setItem(DEVICE_TOKENS_KEY, JSON.stringify(all));
  } catch {
    /* this page only */
  }
}

let instance = "";
function instanceId() {
  return (instance ||= crypto.randomUUID());
}

function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}
