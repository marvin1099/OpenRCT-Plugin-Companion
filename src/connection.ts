import { ProtocolClient, type TimerApi } from "./protocol";

export type ConnectionStatus = "inactive" | "connecting" | "connected" | "retrying";
export type StatusHandler = (status: ConnectionStatus, retryInSeconds?: number) => void;

export class ConnectionSupervisor {
  private active = false;
  private connecting = false;
  private retryCount = 0;
  private retryTimer: number | null = null;
  private readonly removeConnectionListener: () => void;

  constructor(
    private readonly client: ProtocolClient,
    private readonly timers: TimerApi,
    private readonly onStatus: StatusHandler,
  ) {
    this.removeConnectionListener = client.addConnectionStateListener((connected) => {
      if (connected) {
        if (this.retryTimer !== null) {
          this.timers.clearTimeout(this.retryTimer);
          this.retryTimer = null;
        }
        this.retryCount = 0;
        this.onStatus("connected");
      } else if (this.active && !this.connecting) {
        this.scheduleRetry();
      }
    });
  }

  activate(): void {
    if (this.active) return;
    this.active = true;
    this.retryCount = 0;
    void this.attemptConnection();
  }

  deactivate(): void {
    this.active = false;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.client.disconnect();
    this.onStatus("inactive");
  }

  retryNow(): void {
    if (!this.active || this.client.connected || this.connecting) return;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryCount = 0;
    void this.attemptConnection();
  }

  dispose(): void {
    this.deactivate();
    this.removeConnectionListener();
  }

  private async attemptConnection(): Promise<void> {
    if (!this.active || this.connecting || this.client.connected) return;
    this.connecting = true;
    this.onStatus("connecting");
    let failed = false;
    try {
      await this.client.connect();
    } catch {
      failed = true;
    } finally {
      this.connecting = false;
    }
    if (failed && this.active) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (!this.active || this.retryTimer !== null || this.connecting) return;
    const delay = retryDelay(this.retryCount);
    this.retryCount += 1;
    this.onStatus("retrying", delay / 1_000);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      void this.attemptConnection();
    }, delay);
  }
}

export function retryDelay(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return Math.min(30_000, 1_000 * 2 ** Math.min(safeAttempt, 5));
}
