import type { GatewayClient, GatewayEvent } from "./gateway";
import { errorText } from "./gateway";
import { extractText } from "./chat";

// Realtime Talk over the OpenClaw gateway relay: what the Control UI does when the realtime
// voice provider runs server-side (transport "gateway-relay", no browser session).
//
//   -> talk.session.create {sessionKey, mode:"realtime", transport:"gateway-relay", brain:"agent-consult"}
//   <- {provider, transport:"gateway-relay", relaySessionId, audio:{inputEncoding:"pcm16",
//        inputSampleRateHz:24000, outputEncoding, outputSampleRateHz}, ...}
//   -> talk.session.appendAudio {sessionId, audioBase64 (PCM16 LE mono), timestamp}   per 4096 samples
//   <- event talk.event {relaySessionId, type: ready | audio{audioBase64} | clear | mark{markName}
//        | transcript{role, text, final} | toolCall{callId, name, args, forced} | toolCallCancelled
//        | toolResult | error{message} | close{reason}, talkEvent?:{type, turnId, ...}}
//   -> talk.session.acknowledgeMark {sessionId, markName}   once the audio before the mark played
//   -> talk.session.cancelOutput {sessionId, reason:"barge-in", turnId}   the agent is talked over
//   -> talk.session.submitToolResult {sessionId, callId, result, options?}
//   -> talk.session.close {sessionId}
// The voice call is the gateway's (it saves the transcripts to the chat session itself).
// openclaw_agent_consult (the voice asking the OpenClaw agent) runs from here, as in the Control
// UI: talk.client.toolCall starts an agent run, its chat final is the tool's result.

export type TalkStatus = "idle" | "connecting" | "listening" | "thinking" | "error";

export interface TalkCallbacks {
  onStatus?: (status: TalkStatus, detail?: string) => void;
  onTranscript?: (t: { role: "user" | "assistant"; text: string; final: boolean }) => void;
  /** microphone level 0..1, about 10 times a second */
  onLevel?: (level: number) => void;
}

const CONSULT_TOOL = "openclaw_agent_consult";
const CONTROL_TOOL = "openclaw_agent_control";
const BARGE_IN_RMS = 0.02,
  BARGE_IN_PEAK = 0.08,
  BARGE_IN_FRAMES = 2;
// The Control UI fails a call at 4 appends in flight. Here a stalled frame (the page was busy)
// releases the mic frames captured meanwhile in one burst, which counted as "fell
// behind" though the gateway answers in ~7 ms; so the gateway is judged by how long its oldest
// pending append has waited, and the count only caps memory.
const MAX_PENDING_APPENDS = 24;
const APPEND_STALL_MS = 2_500;
const APPEND_TIMEOUT_MS = 8_000;
const CLOSE_TIMEOUT_MS = 8_000;
const CONSULT_TIMEOUT_MS = 120_000;
const EMPTY_FINAL_GRACE_MS = 1_500;
const MAX_QUEUED_S = 10,
  MAX_SOURCES = 320;

interface RelaySession {
  provider: string;
  transport: string;
  relaySessionId: string;
  audio: {
    inputEncoding: string;
    inputSampleRateHz: number;
    outputEncoding: string;
    outputSampleRateHz: number;
  };
}
interface RelayEvent {
  relaySessionId?: string;
  type?: string;
  talkEvent?: { type?: string; turnId?: string; final?: boolean };
  audioBase64?: string;
  markName?: string;
  role?: "user" | "assistant";
  text?: string;
  final?: boolean;
  callId?: string;
  name?: string;
  args?: unknown;
  forced?: boolean;
  message?: string;
  reason?: string;
}
interface DelayedResult {
  callId: string;
  result: unknown;
  options?: { willContinue?: boolean; suppressResponse?: boolean };
  timer?: number | undefined;
}

export type SpeechTap = (
  samples: Float32Array,
  sampleRate: number,
  when: number,
  context: AudioContext,
) => void;

/** the agent's voice from the relay: PCM queued to play back to back */
export class TalkPlayer {
  private playhead = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private analyser: AnalyserNode | null = null;
  private meter = new Float32Array(512);
  private context: AudioContext | null = null;
  /** told each chunk as it is queued (for whatever follows the sound) */
  readonly taps = new Set<SpeechTap>();

  get ctx() {
    return this.context;
  }
  set ctx(ctx: AudioContext | null) {
    this.context = ctx;
    this.analyser = ctx ? ctx.createAnalyser() : null;
    if (ctx && this.analyser) {
      this.analyser.fftSize = 512;
      this.analyser.connect(ctx.destination);
    }
  }

  get queuedUntil() {
    return this.playhead;
  }
  get isPlaying() {
    return this.sources.size > 0;
  }

  /** how loud what plays now is, 0..1 */
  level(): number {
    if (!this.analyser || !this.isPlaying) return 0;
    this.analyser.getFloatTimeDomainData(this.meter);
    return Math.min(1, Math.sqrt(measure(this.meter).rms / 0.25));
  }

  play(base64: string, rate: number): "queued" | "ignored" | "overflow" {
    const ctx = this.context;
    if (!ctx || !this.analyser) return "ignored";
    const startAt = Math.max(ctx.currentTime, this.playhead);
    const room = MAX_QUEUED_S - Math.max(0, startAt - ctx.currentTime);
    const n = Math.floor(decodedLength(base64) / 2);
    if (this.sources.size >= MAX_SOURCES || room <= 0 || n / rate > room) return "overflow";
    let samples: Float32Array;
    try {
      samples = pcm16ToFloat(base64);
    } catch {
      return "ignored";
    }
    if (!samples.length) return "ignored";
    const buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    this.sources.add(src);
    src.addEventListener("ended", () => this.sources.delete(src));
    src.buffer = buffer;
    src.connect(this.analyser);
    src.start(startAt);
    this.playhead = startAt + samples.length / rate;
    for (const tap of this.taps) {
      try {
        tap(samples, rate, startAt, ctx);
      } catch (e) {
        console.error("[openclaw] speech tap failed", e);
      }
    }
    return "queued";
  }

  stop() {
    const sources = [...this.sources];
    this.sources.clear();
    this.playhead = this.context?.currentTime ?? 0;
    for (const s of sources) {
      try {
        s.stop();
      } catch {
        /* ended */
      }
    }
  }
}

export class TalkRelay {
  readonly player = new TalkPlayer();
  status: TalkStatus = "idle";
  private session: RelaySession | null = null;
  private media: MediaStream | null = null;
  private inputContext: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sink: GainNode | null = null;
  private meterTimer = 0;
  private unsubscribe: (() => void) | null = null;
  private early: RelayEvent[] = []; // events before talk.session.create answered
  private closed = true;
  private appends = new Map<Promise<unknown>, number>(); // pending append -> when it was sent
  private appendAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private cancelRequested = false;
  private pendingCancels = 0;
  private overflowed = false;
  private speechFrames = 0;
  private lastError: string | undefined;
  private markTimers = new Set<number>();
  private toolAborts = new Map<string, AbortController>();
  private completedTools = new Set<string>();
  private submittingTools = new Set<string>();
  private delayed = new Set<DelayedResult>();

  /** `sessionKey`: the session a call joins (set between calls) */
  constructor(
    private gw: GatewayClient,
    public sessionKey: string,
    private cb: TalkCallbacks = {},
  ) {}

  get active() {
    return !this.closed;
  }

  async start() {
    if (!this.closed) return;
    this.closed = false;
    this.setStatus("connecting");
    this.early = [];
    this.unsubscribe = this.gw.addEventListener((e) => this.onGatewayEvent(e));
    try {
      this.media = await navigator.mediaDevices.getUserMedia({
        audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: true },
      });
      if (this.closed) return this.releaseMedia();
      const session = await this.gw.request<RelaySession>(
        "talk.session.create",
        {
          sessionKey: this.sessionKey,
          mode: "realtime",
          transport: "gateway-relay",
          brain: "agent-consult",
        },
        { timeoutMs: 30_000 },
      );
      if (this.closed) {
        void this.gw
          .request("talk.session.close", { sessionId: session.relaySessionId })
          .catch(() => undefined);
        return;
      }
      if (session?.transport !== "gateway-relay" || !session.relaySessionId)
        throw new Error(`unexpected Talk transport ${session?.transport}`);
      if (session.audio?.inputEncoding !== "pcm16" || session.audio?.outputEncoding !== "pcm16")
        throw new Error("Talk needs PCM16 audio");
      this.session = session;
      this.inputContext = new AudioContext({ sampleRate: session.audio.inputSampleRateHz });
      this.player.ctx = new AudioContext({ sampleRate: session.audio.outputSampleRateHz });
      this.appendAbort = new AbortController();
      this.startMicrophone();
      const early = this.early.filter((e) => e.relaySessionId === session.relaySessionId);
      this.early = [];
      for (const e of early) this.handle(e);
    } catch (e) {
      this.setStatus("error", errorText(e));
      this.stop();
    }
  }

  stop() {
    const session = this.session,
      wasOpen = !this.closed;
    this.stopLocal();
    if (wasOpen && session) {
      void this.gw
        .request(
          "talk.session.close",
          { sessionId: session.relaySessionId },
          { timeoutMs: CLOSE_TIMEOUT_MS },
        )
        .catch(() => undefined);
    }
    if (this.status !== "error") this.setStatus("idle");
  }

  private stopLocal() {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.early = [];
    this.stopMicrophone();
    this.appendAbort?.abort();
    this.appendAbort = null;
    this.appends.clear();
    this.markTimers.forEach((t) => window.clearTimeout(t));
    this.markTimers.clear();
    for (const d of this.delayed) this.discardDelayed(d);
    this.abortConsults();
    this.overflowed = false;
    this.activeTurnId = null;
    this.player.stop();
    void this.player.ctx?.close();
    this.player.ctx = null;
    this.session = null;
  }

  // ---------------------------------------------------------------- microphone

  private startMicrophone() {
    const ctx = this.inputContext!,
      media = this.media!;
    this.source = ctx.createMediaStreamSource(media);
    this.processor = ctx.createScriptProcessor(4096, 1, 1);
    this.sink = ctx.createGain();
    this.sink.gain.value = 0; // in the graph, but no local monitor to feed back into barge-in
    this.processor.onaudioprocess = (ev) => this.onMicFrame(ev.inputBuffer.getChannelData(0));
    this.source.connect(this.processor);
    this.processor.connect(this.sink);
    this.sink.connect(ctx.destination);
    if (this.cb.onLevel) {
      const analyser = ctx.createAnalyser(),
        buf = new Float32Array(512);
      analyser.fftSize = 512;
      this.source.connect(analyser);
      let level = 0,
        floor = 0.01;
      this.meterTimer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        const f = measure(buf),
          signal = 0.65 * f.rms + 0.35 * f.peak;
        if (signal <= Math.max(0.02, floor * 2)) floor = 0.95 * floor + 0.05 * signal;
        const target = Math.min(1, Math.sqrt(Math.max(0, signal - floor * 1.5) / 0.18));
        level =
          (target > level ? 0.65 : 0.18) * target + (1 - (target > level ? 0.65 : 0.18)) * level;
        this.cb.onLevel!(level < 0.01 ? 0 : level);
      }, 100);
    }
  }

  private stopMicrophone() {
    window.clearInterval(this.meterTimer);
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
    }
    this.processor = null;
    this.sink?.disconnect();
    this.sink = null;
    this.source?.disconnect();
    this.source = null;
    void this.inputContext?.close();
    this.inputContext = null;
    this.releaseMedia();
    this.cb.onLevel?.(0);
  }

  private releaseMedia() {
    this.media?.getTracks().forEach((t) => t.stop());
    this.media = null;
  }

  private onMicFrame(samples: Float32Array) {
    if (this.closed || !this.session) return;
    if (this.detectBargeIn(samples)) this.cancelOutput("barge-in");
    const abort = this.appendAbort;
    // live frames go stale once the gateway falls behind: fail instead of building latency
    if (!abort || abort.signal.aborted || this.pendingCancels) return;
    const now = performance.now();
    let oldest = now;
    for (const t of this.appends.values()) oldest = Math.min(oldest, t);
    if (this.appends.size >= MAX_PENDING_APPENDS || now - oldest > APPEND_STALL_MS) {
      this.failCall("Talk audio input fell behind");
      return;
    }
    const req = this.gw
      .request(
        "talk.session.appendAudio",
        {
          sessionId: this.session.relaySessionId,
          audioBase64: bytesToBase64(floatToPcm16(samples)),
          timestamp: Math.round((this.inputContext?.currentTime ?? 0) * 1000),
        },
        { signal: abort.signal, timeoutMs: APPEND_TIMEOUT_MS },
      )
      .catch((e) => {
        if (!(e instanceof DOMException)) this.failCall(e);
      });
    this.appends.set(req, now);
    void req.finally(() => this.appends.delete(req));
  }

  private detectBargeIn(samples: Float32Array) {
    if (!this.player.isPlaying || this.cancelRequested) {
      this.speechFrames = 0;
      return false;
    }
    const f = measure(samples);
    this.speechFrames =
      f.rms >= BARGE_IN_RMS && f.peak >= BARGE_IN_PEAK ? this.speechFrames + 1 : 0;
    return this.speechFrames >= BARGE_IN_FRAMES;
  }

  private failCall(error: unknown) {
    if (this.closed) return;
    this.setStatus("error", errorText(error));
    this.stop();
  }

  // ---------------------------------------------------------------- relay events

  private onGatewayEvent(e: GatewayEvent) {
    if (e.event !== "talk.event" || this.closed) return;
    const ev = e.payload as RelayEvent;
    if (!this.session) {
      // still creating: keep what arrives (bounded)
      if (this.early.length < 32) this.early.push(ev);
      return;
    }
    this.handle(ev);
  }

  private handle(ev: RelayEvent) {
    const session = this.session;
    if (!session || ev.relaySessionId !== session.relaySessionId || this.closed) return;
    try {
      switch (ev.type) {
        case "ready":
          this.setStatus("listening");
          return;
        case "audio": {
          if (!ev.audioBase64 || this.overflowed) return;
          const turnId = ev.talkEvent?.turnId?.trim();
          if (!turnId) {
            this.failCall("Talk audio without a turn id");
            return;
          }
          this.activeTurnId = turnId;
          this.cancelRequested = false;
          this.speechFrames = 0;
          if (this.player.play(ev.audioBase64, session.audio.outputSampleRateHz) === "overflow") {
            this.overflowed = true;
            this.cancelOutput("playback-overflow", false);
          }
          return;
        }
        case "clear":
          if (ev.talkEvent?.turnId && ev.talkEvent.turnId !== this.activeTurnId) return;
          this.overflowed = false;
          this.stopOutput(this.pendingCancels === 0);
          this.activeTurnId = null;
          if (ev.talkEvent?.type === "turn.cancelled") this.abortConsults();
          return;
        case "mark":
          if (ev.markName) this.ackMark(ev.markName);
          return;
        case "transcript":
          if (ev.role && ev.text)
            this.cb.onTranscript?.({ role: ev.role, text: ev.text, final: ev.final ?? false });
          return;
        case "toolCall":
          void this.onToolCall(ev).catch((err) => this.reportError(err));
          return;
        case "toolCallCancelled":
          this.cancelTool(ev.callId);
          return;
        case "toolResult":
          if (
            ev.talkEvent?.type !== "tool.progress" &&
            !(ev.talkEvent?.type === "tool.result" && ev.talkEvent.final === false)
          )
            this.completeTool(ev.callId);
          return;
        case "error":
          this.lastError = ev.message || "Talk relay failed";
          this.setStatus("error", this.lastError);
          return;
        case "close":
          this.abortConsults();
          if (ev.reason === "error") this.setStatus("error", this.lastError ?? "Talk relay closed");
          this.stopLocal();
          if (ev.reason !== "error") this.setStatus("idle");
          return;
      }
    } catch (err) {
      this.failCall(err);
    }
  }

  private stopOutput(releaseDelayed = true) {
    this.player.stop();
    this.speechFrames = 0;
    if (releaseDelayed) this.flushDelayed();
  }

  private playbackDelayMs() {
    const ctx = this.player.ctx;
    return ctx ? Math.max(0, Math.ceil((this.player.queuedUntil - ctx.currentTime) * 1000)) : 0;
  }

  /** acknowledge a mark once the audio queued before it has played */
  private ackMark(markName: string) {
    const wait = this.playbackDelayMs();
    if (wait > 0) {
      const t = window.setTimeout(() => {
        this.markTimers.delete(t);
        this.ackMark(markName);
      }, wait);
      this.markTimers.add(t);
      return;
    }
    if (this.closed || !this.session) return;
    void this.gw
      .request("talk.session.acknowledgeMark", { sessionId: this.session.relaySessionId, markName })
      .catch((e) => this.reportError(e));
  }

  /** talked over (or too much queued): stop the voice and tell the provider which turn */
  private cancelOutput(reason: string, requirePlayback = true) {
    if ((requirePlayback && !this.player.isPlaying) || this.cancelRequested || !this.session)
      return;
    const turnId = this.activeTurnId;
    if (!turnId) {
      this.failCall("Talk output without a turn id");
      return;
    }
    this.cancelRequested = true;
    this.pendingCancels += 1; // completed consult results wait until the cancellation is recorded
    for (const d of this.delayed)
      if (d.timer !== undefined) {
        window.clearTimeout(d.timer);
        d.timer = undefined;
      }
    this.stopOutput(false);
    void this.gw
      .request<{ status?: string; turnId?: string }>("talk.session.cancelOutput", {
        sessionId: this.session.relaySessionId,
        reason,
        turnId,
      })
      .then((res) => {
        const waitsForClear = res?.status === undefined || res.status === "applied";
        if (waitsForClear && res?.turnId !== undefined && res.turnId !== turnId)
          throw new Error("Talk cancellation rejected");
        this.pendingCancels -= 1;
        if (this.pendingCancels === 0) this.flushDelayed();
      })
      .catch((e) => {
        this.pendingCancels -= 1;
        this.reportError(e);
        this.stop();
      });
  }

  // ---------------------------------------------------------------- tools

  private async onToolCall(ev: RelayEvent) {
    const callId = ev.callId?.trim(),
      name = ev.name?.trim();
    if (!callId || !name || !this.session) return;
    if (name === CONTROL_TOOL)
      return this.runTool(callId, () => this.agentControl(callId, ev.args));
    if (name !== CONSULT_TOOL)
      return this.submitResult(callId, { error: `Tool "${name}" not available in browser Talk` });
    return this.runTool(callId, async (signal) => {
      if (ev.forced) {
        await this.submitResult(
          callId,
          {
            status: "working",
            tool: CONSULT_TOOL,
            message:
              "Tell the person briefly that you are checking, then wait for the final OpenClaw result before answering with the actual result.",
          },
          { willContinue: true },
        );
        if (this.completedTools.has(callId)) return;
        if (signal.aborted) return this.submitResult(callId, { status: "cancelled" });
      }
      await this.consult(callId, ev.args, signal);
    });
  }

  private async runTool(callId: string, run: (signal: AbortSignal) => Promise<void>) {
    const abort = new AbortController();
    this.toolAborts.set(callId, abort);
    try {
      await run(abort.signal);
    } finally {
      if (this.toolAborts.get(callId) === abort) this.toolAborts.delete(callId);
    }
  }

  /** the voice asks the OpenClaw agent: a run in the chat session, its final text is the answer */
  private async consult(callId: string, rawArgs: unknown, signal: AbortSignal) {
    const cancelled = { status: "cancelled", message: "Cancelled the active OpenClaw run." };
    this.setStatus("thinking");
    let run: { runId: string; agentId?: string; agentSessionKey?: string } | undefined;
    let aborted = false;
    const abortRun = () => {
      aborted = true;
      if (run)
        void this.gw
          .request("chat.abort", {
            sessionKey: run.agentSessionKey,
            agentId: run.agentId,
            runId: run.runId,
          })
          .catch(() => undefined);
    };
    if (signal.aborted) return this.submitResult(callId, cancelled);
    signal.addEventListener("abort", abortRun, { once: true });
    let submitted = false;
    try {
      const args = typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : (rawArgs ?? {});
      run = await this.gw.request("talk.client.toolCall", {
        sessionKey: this.sessionKey,
        voiceSessionId: this.session!.relaySessionId,
        callId,
        name: CONSULT_TOOL,
        args,
        relaySessionId: this.session!.relaySessionId,
      });
      if (signal.aborted) {
        abortRun();
        submitted = true;
        return await this.submitResult(callId, cancelled);
      }
      const text = await this.waitForChat(run!.runId, signal);
      submitted = true;
      await this.submitResult(callId, { result: text });
    } catch (e) {
      if (submitted) throw e;
      await this.submitResult(
        callId,
        aborted || signal.aborted || isAbort(e) ? cancelled : { error: errorText(e) },
      );
    } finally {
      signal.removeEventListener("abort", abortRun);
      if (!aborted && !signal.aborted && !this.closed) this.setStatus("listening");
    }
  }

  private waitForChat(runId: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      let done = false,
        emptyWait = false,
        graceTimer = 0;
      const finish = (f: () => void) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        window.clearTimeout(graceTimer);
        signal.removeEventListener("abort", onAbort);
        off();
        f();
      };
      const timer = window.setTimeout(
        () => finish(() => reject(new Error("OpenClaw tool call timed out"))),
        CONSULT_TIMEOUT_MS,
      );
      const onAbort = () =>
        finish(() => reject(new DOMException("OpenClaw tool call aborted", "AbortError")));
      signal.addEventListener("abort", onAbort, { once: true });
      const off = this.gw.addEventListener((e) => {
        if (e.event !== "chat") return;
        const p = e.payload as Record<string, any> | undefined;
        if (!p || p.runId !== runId) return;
        if (p.state === "final") {
          const text = extractText(p.message);
          if (text) finish(() => resolve(text));
          else if (!emptyWait) {
            // a final with no text: ask how the run ended
            emptyWait = true;
            void this.gw
              .request<{ status?: string; error?: string }>("agent.wait", {
                runId,
                timeoutMs: CONSULT_TIMEOUT_MS,
              })
              .then(
                (r) => {
                  if (r?.status === "error")
                    finish(() => reject(new Error(r.error || "OpenClaw run failed")));
                  else if (r?.status !== "timeout")
                    graceTimer = window.setTimeout(
                      () => finish(() => resolve("OpenClaw finished with no text.")),
                      EMPTY_FINAL_GRACE_MS,
                    );
                },
                (err) => finish(() => reject(err)),
              );
          }
        } else if (p.state === "aborted")
          finish(() =>
            reject(new DOMException(p.errorMessage ?? "OpenClaw tool call aborted", "AbortError")),
          );
        else if (p.state === "error")
          finish(() => reject(new Error(p.errorMessage ?? "OpenClaw tool call failed")));
      });
    });
  }

  private async agentControl(callId: string, rawArgs: unknown) {
    let result: unknown;
    try {
      const args = (
        typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : (rawArgs ?? {})
      ) as Record<string, unknown>;
      const text = [args.text, args.message, args.request, args.query].find(
        (v) => typeof v === "string" && v.trim(),
      ) as string | undefined;
      if (!text) throw new Error("text required");
      result = await this.gw.request("talk.session.steer", {
        sessionId: this.session!.relaySessionId,
        sessionKey: this.sessionKey,
        text: text.trim(),
        ...(typeof args.mode === "string" ? { mode: args.mode } : {}),
      });
    } catch (e) {
      if (isAbort(e)) return;
      result = { error: errorText(e) };
    }
    await this.submitResult(callId, result);
  }

  /** results wait until the voice has finished speaking (and for a pending cancellation), unless
   *  they only acknowledge (willContinue): the provider must not answer over itself or from a
   *  cut-off turn */
  private async submitResult(callId: string, result: unknown, options?: DelayedResult["options"]) {
    if (this.completedTools.has(callId)) return;
    const letsProviderAnswer = options?.suppressResponse !== true && options?.willContinue !== true;
    if (
      !this.closed &&
      letsProviderAnswer &&
      (this.pendingCancels > 0 || this.playbackDelayMs() > 0)
    ) {
      const d: DelayedResult = { callId, result, ...(options ? { options } : {}) };
      this.delayed.add(d);
      this.rescheduleDelayed(d);
      return;
    }
    await this.sendResult(callId, result, options);
  }

  private async sendResult(callId: string, result: unknown, options?: DelayedResult["options"]) {
    if (this.completedTools.has(callId) || !this.session) return;
    this.submittingTools.add(callId);
    try {
      await this.gw.request("talk.session.submitToolResult", {
        sessionId: this.session.relaySessionId,
        callId,
        result,
        ...(options ? { options } : {}),
      });
    } finally {
      this.submittingTools.delete(callId);
    }
  }

  private rescheduleDelayed(d: DelayedResult) {
    if (this.closed) return this.discardDelayed(d);
    if (this.pendingCancels > 0) return;
    const wait = this.playbackDelayMs();
    if (wait > 0) {
      d.timer = window.setTimeout(() => {
        d.timer = undefined;
        this.rescheduleDelayed(d);
      }, wait);
      return;
    }
    this.discardDelayed(d);
    void this.sendResult(d.callId, d.result, d.options).catch((e) => this.reportError(e));
  }

  private flushDelayed() {
    for (const d of this.delayed) {
      this.discardDelayed(d);
      if (!this.closed)
        void this.sendResult(d.callId, d.result, d.options).catch((e) => this.reportError(e));
    }
  }

  private discardDelayed(d: DelayedResult) {
    if (d.timer !== undefined) window.clearTimeout(d.timer);
    d.timer = undefined;
    this.delayed.delete(d);
  }

  private completeTool(raw?: string) {
    const callId = raw?.trim();
    if (!callId) return;
    this.completedTools.add(callId);
    if (this.submittingTools.has(callId)) return; // our own result, accepted before its RPC resolved
    this.toolAborts.get(callId)?.abort();
    this.toolAborts.delete(callId);
  }

  private cancelTool(raw?: string) {
    const callId = raw?.trim();
    if (!callId) return;
    this.completedTools.add(callId);
    this.toolAborts.get(callId)?.abort();
    this.toolAborts.delete(callId);
    for (const d of this.delayed) if (d.callId === callId) this.discardDelayed(d);
  }

  private abortConsults() {
    for (const a of this.toolAborts.values()) a.abort();
    this.toolAborts.clear();
  }

  private reportError(e: unknown) {
    if (this.closed) return;
    this.lastError = errorText(e);
    this.setStatus("error", this.lastError);
  }

  private setStatus(s: TalkStatus, detail?: string) {
    this.status = s;
    this.cb.onStatus?.(s, detail);
  }
}

// ---------------------------------------------------------------- PCM helpers

function measure(samples: Float32Array) {
  let peak = 0,
    sum = 0;
  for (const raw of samples) {
    const s = Number.isFinite(raw) ? raw : 0;
    peak = Math.max(peak, Math.abs(s));
    sum += s * s;
  }
  return { peak, rms: samples.length ? Math.sqrt(sum / samples.length) : 0 };
}

function floatToPcm16(samples: Float32Array) {
  const bytes = new Uint8Array(samples.length * 2),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const c = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, c < 0 ? c * 0x8000 : c * 0x7fff, true);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array) {
  let s = "";
  for (let o = 0; o < bytes.length; o += 0x8000)
    s += String.fromCharCode(...bytes.subarray(o, o + 0x8000));
  return btoa(s);
}

function pcm16ToFloat(base64: string) {
  const bin = atob(base64),
    n = bin.length >> 1,
    out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}

function decodedLength(b64: string) {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function isAbort(e: unknown) {
  return (
    (e instanceof DOMException && e.name === "AbortError") ||
    (typeof e === "object" && e !== null && (e as any).name === "AbortError")
  );
}
