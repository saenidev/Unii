// ACP owns a stable stdio connection. Its socket/SSH hop can come and go.
// Only discovery and session configuration can be reconstructed. Work that
// reached a lost connection may already have had an effect, so never replay it.
// A turn the host recorded is recovered instead: the model checks what ran.
import { createInterface } from "node:readline";

type Frame = { anchor?: number; jsonrpc?: string; id?: string | number; method?: string; params?: any; result?: any; error?: any; local?: string };
export type Channel = { send: (msg: Frame) => void; close: () => void };
export type Dial = (receive: (msg: Frame) => void, lost: () => void) => Promise<Channel>;
type Session = { params: any; settings: Record<string,string>; instructions?: string; runtime?: string; followJobs?:boolean; refused?: string };
// anchor is the request the host recorded for this turn. Without it, another
// interrupted turn of the session could be recovered in its place.
type Sent = Frame & { tries?: number; stopped?: boolean };
type Held = { request: Sent; since: number; timer: ReturnType<typeof setTimeout> };
const maxTries = 3;
// The host answered, and said no. The link works, so dialling again can't help.
class Refused extends Error {}
const settings = ["model", "thought_level", "speed", "harness"];
const safe = new Set(["initialize","session/new","session/resume"]);
const disconnected = "Private connection interrupted. Work may already have run. Reconnecting without replaying it. Check /unii recover before continuing.";

export class Continuity {
  private channel?: Channel;
  private next = 0;
  private ready = false;
  private closed = false;
  private failures = 0;
  private last = 0;
  private heartbeat?: ReturnType<typeof setInterval>;
  private probing = false;
  private expiry = new Map<number|string, ReturnType<typeof setTimeout>>();
  private timer?: ReturnType<typeof setTimeout>;
  private initialize?: any;
  private sessions = new Map<string,Session>();
  private sent = new Map<number|string,Sent>();
  private held = new Map<number|string,Held>();
  private queue = new Map<number|string,{ message: Frame; timer: ReturnType<typeof setTimeout> }>();
  private internal = new Map<string,(frame?: Frame) => void>();

  constructor(private dial: Dial, private display: (msg: Frame) => void, private delay = 250,
    private interval = 15000, private timeout = 10000, private patience = 15 * 60000) {}

  // Probe the account host, independently of model output or approvals.
  // initialize is read-only and also works during a rolling upgrade.
  private probe(n: number) {
    if (this.probing || !this.initialize || !this.channel || !this.ready) return;
    this.probing = true;
    void this.control("initialize", this.initialize).then(frame => {
      if (n !== this.next || this.closed) return;
      this.probing = false;
      if (frame.result?.protocolVersion !== 1) return this.lost(n);
      this.drain(n);
    }, () => this.lost(n));
  }

  private clearTimers() {
    clearInterval(this.heartbeat);
    this.probing = false;
    for (const timer of this.expiry.values()) clearTimeout(timer);
    this.expiry.clear();
  }

  private error(id: Frame["id"], message: string) {
    if (id != null) this.display({jsonrpc:"2.0",id,error:{code:-32001,message}});
  }

  private remember(s: Session | undefined, options: any[]) {
    if (!s || !Array.isArray(options)) return;
    if (options.some(o => o.id === "model")) s.settings = {};
    for (const o of options)
      if (settings.includes(o.id) && typeof o.currentValue === "string")
        s.settings[o.id] = o.currentValue;
  }

  private receive(frame: Frame) {
    this.last = Date.now();
    if (frame.local === "turn") {
      const turn = [...this.sent.values()].find(r => r.method === "session/prompt" && r.params.sessionId === frame.params?.sessionId);
      if (turn && Number.isSafeInteger(frame.anchor)) turn.anchor = frame.anchor;
      return;
    }
    const { id, method, result, params } = frame;
    if (!method && typeof id === "string" && this.internal.has(id)) {
      this.internal.get(id)!(frame);
      return;
    }
    if (!method && id != null) {
      const request = this.sent.get(id);
      this.sent.delete(id);
      clearTimeout(this.expiry.get(id));
      this.expiry.delete(id);
      if (!request) return;
      if (result && request.method === "initialize") this.initialize = request.params ?? {};
      if (result?.sessionId && (request.method === "session/new" || request.method === "session/resume")) {
        this.sessions.set(result.sessionId, { params: request.params, settings:{} });
      }
      this.remember(this.sessions.get(result?.sessionId ?? request.params?.sessionId), result?.configOptions);
      this.failures = 0;
    }
    if (method === "session/update" && params.update?.sessionUpdate === "config_option_update") {
      const session = this.sessions.get(params.sessionId);
      this.remember(session, params.update.configOptions);
      const follow = params.update._meta?.uniiFollowJobs;
      if (session && typeof follow === "boolean") session.followJobs = follow;
    }
    this.display(frame);
  }

  private control(method: string, params: any) {
    const id = "unii-resume-" + crypto.randomUUID();
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => done(), this.timeout);
      const done = (frame?: Frame) => {
        clearTimeout(timer);
        this.internal.delete(id);
        if (frame?.error) reject(new Refused(String(frame.error.message ?? "Could not resume Unii.")));
        else if (!frame) reject(Error("Could not resume Unii."));
        else resolve(frame);
      };
      this.internal.set(id, done);
      try { this.channel!.send({jsonrpc:"2.0",id,method,params}); }
      catch { done(); }
    });
  }

  private lost(n: number) {
    if (n !== this.next || this.closed) return;
    // Closing ends the jobs it ran. Show those rows before this generation's
    // events are dropped, or T3 keeps them running.
    const old = this.channel;
    this.channel = undefined;
    old?.close();
    if (n !== this.next) return;
    this.next++;
    this.clearTimers();
    this.ready = false;
    for (const done of this.internal.values()) done();
    for (const [id, request] of this.sent) {
      if (safe.has(request.method!) && this.failures < 2) this.enqueue(request);
      else if (safe.has(request.method!)) this.error(id, "Unii did not acknowledge session setup. Check the account host.");
      else if (request.stopped) this.stopped(id);
      else if (request.anchor !== undefined && (request.tries ?? 0) < maxTries) this.hold(id, request);
      else this.error(id, disconnected);
    }
    this.sent.clear();
    const ms = Math.min(10000, this.delay * 2 ** Math.min(this.failures++, 6));
    this.timer = setTimeout(() => void this.start(), ms);
  }

  private stopped(id: Frame["id"]) {
    this.display({ jsonrpc:"2.0", id, result:{ stopReason:"cancelled" } });
  }

  private say(sessionId: string, text: string) {
    this.display({ jsonrpc:"2.0", method:"session/update", params:{ sessionId, update:{
      sessionUpdate:"agent_message_chunk", messageId:crypto.randomUUID(), content:{ type:"text", text } } } });
  }

  // T3's prompt stays open, so Stop still works while the link is down.
  private hold(id: number|string, request: Sent) {
    const timer = setTimeout(() => this.unhold(id) && this.error(id, disconnected), this.patience);
    this.held.set(id, { request, since:Date.now(), timer });
    this.say(request.params.sessionId, "Connection lost. This turn will continue when it returns.");
  }

  private unhold(id: number|string) {
    clearTimeout(this.held.get(id)?.timer);
    return this.held.delete(id);
  }

  private recover() {
    for (const [id, { request, since }] of [...this.held]) {
      this.unhold(id);
      const sessionId = request.params.sessionId;
      const session = this.sessions.get(sessionId);
      // A timer can stall while the laptop sleeps.
      if (!session || Date.now() - since > this.patience) { this.error(id, disconnected); continue; }
      if (session.refused) { this.error(id, session.refused); continue; }
      this.sent.set(id, { ...request, tries:(request.tries ?? 0) + 1 });
      this.say(sessionId, "Connected again. Checking what already ran before continuing.");
      this.channel!.send({ jsonrpc:"2.0", id, method:"session/prompt", params:{ sessionId,
        prompt:[{ type:"text", text:"/unii recover resume turn #" + request.anchor }] } });
    }
  }

  async start() {
    if (this.closed) return;
    const n = ++this.next;
    const lost = () => this.lost(n);
    try {
      const channel = await this.dial(frame => {
        if (this.next === n && !this.closed) this.receive(frame);
      }, lost);
      if (this.closed || n !== this.next) return channel.close();
      this.channel = channel;
      this.heartbeat = setInterval(() => {
        // Open but idle tabs need only one check before the stale-prompt
        // threshold. Keep the full heartbeat rate while work is outstanding.
        if (n === this.next && this.ready && this.sessions.size &&
            (this.sent.size || Date.now() - this.last >= 45000)) this.probe(n);
      }, this.interval);
      this.heartbeat.unref?.();
      if (this.initialize) {
        await this.control("initialize", this.initialize);
        for (const [sessionId, s] of this.sessions) try {
          s.refused = undefined;
          const response = await this.control("session/resume", {
            ...s.params, sessionId, _meta: { ...s.params._meta,
              uniiResume: { settings:{ ...s.settings }, instructions:s.instructions, runtime:s.runtime, followJobs:s.followJobs } },
          });
          if (response.result?.sessionId !== sessionId) throw Error("Wrong session resumed.");
          let options = response.result.configOptions;
          let restored = true;
          // A rolling upgrade may connect to an older host that does not
          // understand our resume metadata. Restore acknowledged picks only.
          for (const configId of settings) {
            const value = s.settings[configId];
            if (configId === "harness" && !options?.some((o:any) => o.id === configId)) continue;
            if (!value || options?.some((o:any) => o.id === configId && o.currentValue === value)) continue;
            // The host says why at the next prompt. Keep the pick it refused,
            // so another reconnect can't run its default model instead.
            try {
              const ack = await this.control("session/set_config_option", {sessionId,configId,value});
              options = ack.result?.configOptions;
            } catch (error) {
              if (!(error instanceof Refused)) throw error;
            }
            if (!options?.some((o:any) => o.id === configId && o.currentValue === value)) restored = false;
          }
          if (restored) this.remember(s, options);
        } catch (error) {
          // One session's refusal must not block the others on this link.
          if (!(error instanceof Refused)) throw error;
          s.refused = "Unii could not resume this session: " + error.message;
        }
      }
      this.drain(n);
    } catch { lost(); }
  }

  private drain(n: number) {
    if (this.closed || n !== this.next) return;
    this.ready = true;
    try { this.recover(); } catch { return this.lost(n); }
    for (const [id, queued] of this.queue) {
      clearTimeout(queued.timer);
      this.queue.delete(id);
      this.input(queued.message);
    }
  }

  private enqueue(message: Frame) {
    if (message.id == null) return;
    const id = message.id;
    if (this.queue.has(id)) return;
    if (this.queue.size >= 32) return this.error(id, "Connection busy. This request was not sent.");
    const timer = setTimeout(() => {
      this.queue.delete(id);
      this.error(id, "Unii is reconnecting. This request was not sent.");
    }, 20000);
    this.queue.set(id, { message, timer });
  }

  input(msg: Frame) {
    if (this.closed || msg.local) return;
    const sid = msg.params?.sessionId;
    if (msg.method === "session/close" || msg.method === "session/cancel") {
      for (const [id, q] of this.queue) if (q.message.params?.sessionId === sid) {
        this.queue.delete(id);
        clearTimeout(q.timer);
        this.error(id, "Cancelled before sending.");
      }
      for (const [id, { request }] of [...this.held])
        if (request.params.sessionId === sid && this.unhold(id)) this.stopped(id);
      for (const request of this.sent.values())
        if (request.method === "session/prompt" && request.params.sessionId === sid) request.stopped = true;
      if (msg.method === "session/close") this.sessions.delete(sid);
      if (!this.ready) {
        if (msg.id != null) this.display({ jsonrpc:"2.0", id:msg.id, result:{} });
        return;
      }
    }
    if (!this.ready || !this.channel) {
      // Permission replies from a previous transport are never queued.
      if (msg.method) this.enqueue(msg);
      return;
    }
    if (msg.method === "session/prompt" && this.initialize && Date.now() - this.last > 60000) {
      // Detect a dead connection after laptop sleep before forwarding work.
      const n = this.next;
      this.enqueue(msg);
      this.probe(n);
      if (n === this.next && this.probing) this.ready = false;
      return;
    }
    const refused = this.sessions.get(sid)?.refused;
    if (refused && msg.id != null && msg.method && !safe.has(msg.method) && msg.method !== "session/close")
      return this.error(msg.id, refused);
    if (msg.method && msg.id != null) {
      // The transport may scrub server credentials before forwarding.
      // Keep the session setup only in this local process and never log it.
      this.sent.set(msg.id, safe.has(msg.method) ? structuredClone(msg) :
        { id: msg.id, method:msg.method, params:{sessionId:sid} });
      if (safe.has(msg.method)) {
        const generation = this.next;
        this.expiry.set(msg.id, setTimeout(() => this.lost(generation), this.timeout + 5000));
      }
      const s = this.sessions.get(sid);
      if (s && msg.method === "session/prompt") {
        const parts = msg.params.prompt;
        const match = /^<t3_code_instructions>([\s\S]*?)<\/t3_code_instructions>/.exec(parts?.[0]?.text ?? "");
        if (match) s.instructions = match[1].trim();
        const runtime = parts?.find((p:any) => p.type === "text" && p.text?.startsWith("<runtime_info>"));
        if (runtime) s.runtime = runtime.text;
      }
    }
    try { this.channel.send(msg); } catch { this.lost(this.next); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.clearTimers();
    for (const done of this.internal.values()) done();
    for (const queued of this.queue.values()) clearTimeout(queued.timer);
    this.queue.clear();
    for (const id of [...this.held.keys()]) this.unhold(id);
    this.sent.clear();
    this.sessions.clear();
    this.channel?.close();
  }
}

export function serveStdio(dial: Dial) {
  const link = new Continuity(dial, msg => process.stdout.write(JSON.stringify(msg) + "\n"));
  const front = createInterface({input:process.stdin, crlfDelay:Infinity});
  front.on("line", line => {
    try { link.input(JSON.parse(line)); }
    catch { process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON"}}\n'); }
  });
  front.once("close", () => link.close());
  for (const sig of ["SIGINT","SIGTERM"] as const) process.once(sig, () => { link.close(); front.close(); process.stdin.destroy(); });
  void link.start();
}
