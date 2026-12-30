import { Platform } from "react-native";
import { deriveE2eeKey, decryptJson, encryptJson, hashPin } from "../crypto/e2ee";
import { getPersistentClientUid } from "../storage/vault";
import { RelayConnectionState, SavedDevice } from "../types";
import { normalizeRelayHttp, relayHttpToClientWs } from "../utils/qr";

export interface RelayClientEvents {
  onStatusChange: (status: RelayConnectionState) => void;
  onConnected: (info: { device_id: string; device_name: string; e2ee: boolean; state?: any }) => void;
  onAuthFailed: (error: string) => void;
  onMessage: (msg: Record<string, any>) => void;
}

export class VoiceRelayClient {
  private ws: WebSocket | null = null;
  private e2eeKey: Uint8Array | null = null;
  private useE2ee = false;
  private hostOnline = false;
  private manualClose = false;
  private connGen = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongWatchdog: ReturnType<typeof setTimeout> | null = null;
  private lastRxAt = 0;
  private socketOpenedAt = 0;
  private clientUid = "mob_" + Math.random().toString(36).slice(2, 10);
  private target: SavedDevice | null = null;
  private readyWaiters: Array<(ok: boolean) => void> = [];
  private pongWaiters: Array<(ok: boolean) => void> = [];
  private pending = new Map<
    string,
    { resolve: (data: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private events: RelayClientEvents;

  constructor(events: RelayClientEvents) {
    this.events = events;
    getPersistentClientUid()
      .then((uid) => {
        this.clientUid = uid;
      })
      .catch(() => {});
  }

  public isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public isHostOnline(): boolean {
    return this.isOpen() && this.hostOnline;
  }

  public isEncrypted(): boolean {
    return this.useE2ee && this.e2eeKey !== null;
  }

  public async connect(device: SavedDevice): Promise<void> {
    this.disconnect(true);
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.hostOnline = false;
    this.target = {
      ...device,
      relay_url: normalizeRelayHttp(device.relay_url),
    };
    const myGen = ++this.connGen;
    this.events.onStatusChange("connecting");

    try {
      const uid = await getPersistentClientUid();
      this.clientUid = uid;
      const derived = await deriveE2eeKey(this.target.device_id, this.target.pin);
      if (this.manualClose || this.connGen !== myGen) return;
      this.e2eeKey = derived;
    } catch {
      if (this.manualClose || this.connGen !== myGen) return;
      this.e2eeKey = null;
    }

    this._openSocket(myGen);
  }

  private _resolveReady(ok: boolean): void {
    if (!this.readyWaiters.length) return;
    const list = this.readyWaiters.splice(0, this.readyWaiters.length);
    list.forEach((fn) => {
      try {
        fn(ok);
      } catch {}
    });
  }

  private _resolvePongs(ok: boolean): void {
    if (!this.pongWaiters.length) return;
    const list = this.pongWaiters.splice(0, this.pongWaiters.length);
    list.forEach((fn) => {
      try {
        fn(ok);
      } catch {}
    });
  }

  public probePong(timeoutMs = 1800): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return resolve(false);
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(ok);
      };
      const t = setTimeout(() => finish(false), timeoutMs);
      this.pongWaiters.push(finish);
      try {
        this.ws.send('{"type":"ping"}');
      } catch {
        finish(false);
      }
    });
  }

  public async waitForReady(timeoutMs = 6000): Promise<boolean> {
    if (!this.target || this.manualClose) return false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.hostOnline) {
      if (Date.now() - this.lastRxAt <= 14000) return true;
      const alive = await this.probePong(1600);
      if (alive && this.ws && this.ws.readyState === WebSocket.OPEN && this.hostOnline) {
        return true;
      }
      this._cleanupSocket();
      this._openSocket(++this.connGen);
    } else if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING ||
      (this.ws.readyState === WebSocket.OPEN && !this.hostOnline) ||
      (this.ws.readyState === WebSocket.CONNECTING && Date.now() - this.socketOpenedAt > 3200)
    ) {
      // Force fresh reconnect if socket is open-but-hostOffline or stalled in CONNECTING
      this._cleanupSocket();
      this._openSocket(++this.connGen);
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(ok);
      };
      const t = setTimeout(() => finish(false), timeoutMs);
      this.readyWaiters.push(finish);
    });
  }

  private _openSocket(gen: number): void {
    const dev = this.target;
    if (!dev || this.manualClose || gen !== this.connGen) return;

    this._cleanupSocket();
    const url = relayHttpToClientWs(dev.relay_url, dev.device_id);
    this.socketOpenedAt = Date.now();
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || gen !== this.connGen) {
        try {
          ws.close();
        } catch {}
        return;
      }
      this.lastRxAt = Date.now();
      const ph = hashPin(dev.device_id, dev.pin);
      ws.send(
        JSON.stringify({
          type: "connect",
          device_id: dev.device_id,
          pin_hash: ph,
          client_uid: this.clientUid,
          client_label: Platform.OS === "ios" ? "iPhone App" : "Android App",
        })
      );
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          try {
            const sentAt = Date.now();
            ws.send('{"type":"ping"}');
            if (this.pongWatchdog) clearTimeout(this.pongWatchdog);
            this.pongWatchdog = setTimeout(() => {
              this.pongWatchdog = null;
              if (this.ws === ws && !this.manualClose && this.lastRxAt < sentAt) {
                this._cleanupSocket();
                this._openSocket(++this.connGen);
              }
            }, 5000);
          } catch {}
        }
      }, 12000);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || gen !== this.connGen) return;
      this.lastRxAt = Date.now();
      this._resolvePongs(true);
      if (this.pongWatchdog) {
        clearTimeout(this.pongWatchdog);
        this.pongWatchdog = null;
      }

      let msg: Record<string, any>;
      try {
        msg = JSON.parse(String(ev.data || ""));
      } catch {
        return;
      }

      if (msg.type === "pong") return;

      if (msg.type === "e2ee" && this.e2eeKey) {
        try {
          msg = decryptJson(this.e2eeKey, msg);
        } catch {
          // If a large encrypted frame ever fails decode, request fresh state sync immediately
          try {
            this.send({ type: "get_state" });
          } catch {}
          return;
        }
      }

      if (msg.req_id && this.pending.has(msg.req_id)) {
        const entry = this.pending.get(msg.req_id)!;
        this.pending.delete(msg.req_id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
        return;
      }

      if (msg.type === "connected") {
        this.reconnectAttempts = 0;
        this.hostOnline = true;
        this.useE2ee = Boolean(msg.e2ee && this.e2eeKey);
        this._resolveReady(true);
        this.events.onStatusChange("online");
        this.events.onConnected({
          device_id: msg.device_id || dev.device_id,
          device_name: msg.device_name || dev.device_name || dev.device_id,
          e2ee: this.useE2ee,
          state: msg.state,
        });
        return;
      }

      if (msg.type === "host_offline") {
        this.hostOnline = false;
        this._resolveReady(false);
        if (
        msg.type === "state_update" ||
        msg.type === "client_pong" ||
        msg.type === "turn_start" ||
        msg.type === "step_status" ||
        msg.type === "turn_complete" ||
        msg.type === "chunk" ||
        msg.type === "screenshot"
      ) {
        if (!this.hostOnline) {
          this.hostOnline = true;
          this._resolveReady(true);
        }
      }

      this.events.onMessage(msg);
        return;
      }

      if (msg.type === "host_online") {
        this.hostOnline = true;
        this._resolveReady(true);
        if (
        msg.type === "state_update" ||
        msg.type === "client_pong" ||
        msg.type === "turn_start" ||
        msg.type === "step_status" ||
        msg.type === "turn_complete" ||
        msg.type === "chunk" ||
        msg.type === "screenshot"
      ) {
        if (!this.hostOnline) {
          this.hostOnline = true;
          this._resolveReady(true);
        }
      }

      this.events.onMessage(msg);
        return;
      }

      if (msg.type === "auth_failed") {
        const errTxt = String(msg.error || "Incorrect Pairing PIN or PC offline.");
        const isHostOffline = msg.reason === "host_offline" || /\bis offline\b/i.test(errTxt);
        this.hostOnline = false;
        this._resolveReady(false);
        if (isHostOffline && !this.manualClose && this.target) {
          this.events.onStatusChange("offline");
          this._cleanupSocket();
          const delay = Math.min(4000, 1200 + this.reconnectAttempts * 600);
          this.reconnectAttempts++;
          this.reconnectTimer = setTimeout(() => this._openSocket(++this.connGen), delay);
          return;
        }
        this.manualClose = true;
        this.events.onStatusChange("disconnected");
        this.events.onAuthFailed(errTxt);
        this._cleanupSocket();
        return;
      }

      if (
        msg.type === "state_update" ||
        msg.type === "client_pong" ||
        msg.type === "turn_start" ||
        msg.type === "step_status" ||
        msg.type === "turn_complete" ||
        msg.type === "chunk" ||
        msg.type === "screenshot"
      ) {
        if (!this.hostOnline) {
          this.hostOnline = true;
          this._resolveReady(true);
        }
      }

      this.events.onMessage(msg);
    };

    ws.onerror = () => {
      // Handled by onclose
    };

    ws.onclose = () => {
      if (this.ws !== ws || gen !== this.connGen) return;
      this.hostOnline = false;
      this._cleanupSocket();
      this._rejectPending("Connection interrupted");
      this._resolveReady(false);
      this._resolvePongs(false);
      if (!this.manualClose && this.target) {
        this.events.onStatusChange("offline");
        const delay = Math.min(4000, 900 + this.reconnectAttempts * 600);
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => {
          this._openSocket(++this.connGen);
        }, delay);
      } else {
        this.events.onStatusChange("disconnected");
      }
    };
  }

  public send(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const wire =
      this.useE2ee && this.e2eeKey ? encryptJson(this.e2eeKey, payload) : payload;
    const raw = JSON.stringify(wire);
    this.ws.send(raw);
    // iOS NSURLSessionWebSocketTask flush guard: send a tiny follow-up ping after every real send
    // (including small prompt / refine_transcript frames) so frames never stall after AVAudioSession switches
    if (Platform.OS === "ios" && payload.type !== "ping") {
      setTimeout(() => {
        try {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send('{"type":"ping"}');
          }
        } catch {}
      }, 75);
    }
    return true;
  }

  public async rpc<T = Record<string, any>>(
    payload: Record<string, unknown>,
    timeoutMs = 25000
  ): Promise<T> {
    if (!this.isHostOnline() || Date.now() - this.lastRxAt > 14000) {
      const ok = await this.waitForReady(Math.min(3000, timeoutMs));
      if (!ok) {
        throw new Error("Connection interrupted — PC unreachable");
      }
    }
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("Not connected to PC"));
        return;
      }
      const req_id = "m_" + Math.random().toString(36).slice(2, 10);
      // Periodic tiny ping flush on iOS while RPC is in-flight so NSURLSessionWebSocketTask stays awake
      const flushIv =
        Platform.OS === "ios"
          ? setInterval(() => {
              try {
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                  this.ws.send('{"type":"ping"}');
                }
              } catch {}
            }, 2200)
          : null;
      const cleanupFlush = () => {
        if (flushIv) clearInterval(flushIv);
      };
      const timer = setTimeout(() => {
        cleanupFlush();
        this.pending.delete(req_id);
        reject(new Error("PC request timed out"));
      }, timeoutMs);
      this.pending.set(req_id, {
        resolve: (data) => {
          cleanupFlush();
          resolve(data);
        },
        reject: (err) => {
          cleanupFlush();
          reject(err);
        },
        timer,
      });
      if (!this.send({ ...payload, req_id })) {
        cleanupFlush();
        clearTimeout(timer);
        this.pending.delete(req_id);
        reject(new Error("Failed to send to PC"));
      }
    });
  }

  public disconnect(silent = false): void {
    this.manualClose = true;
    this.hostOnline = false;
    this.target = null;
    this.e2eeKey = null;
    this.connGen++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._cleanupSocket();
    this._rejectPending("Disconnected");
    this._resolveReady(false);
    this._resolvePongs(false);
    if (!silent) {
      this.events.onStatusChange("disconnected");
    }
  }

  public ensureConnected(): void {
    if (this.manualClose || !this.target) return;
    this.reconnectAttempts = 0;
    if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING ||
      (this.ws.readyState === WebSocket.OPEN && !this.hostOnline) ||
      (this.ws.readyState === WebSocket.CONNECTING && Date.now() - this.socketOpenedAt > 3200)
    ) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this._cleanupSocket();
      this._openSocket(++this.connGen);
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastRxAt > 14000) {
      this.probePong(1800).then((alive) => {
        if (!alive && !this.manualClose && this.target) {
          this._cleanupSocket();
          this._openSocket(++this.connGen);
        }
      });
    }
  }

  private _cleanupSocket(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongWatchdog) {
      clearTimeout(this.pongWatchdog);
      this.pongWatchdog = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  private _rejectPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }
}
