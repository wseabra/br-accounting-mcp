import type { AppDatabase } from "../db/database.js";
import type { AccountingClient } from "./accounting-client.js";

export class SessionKeepalive {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly client: AccountingClient,
    private readonly db: AppDatabase,
    private readonly intervalMinutes: number,
  ) {}

  start(): void {
    if (this.intervalMinutes <= 0 || this.timer) return;
    const ms = this.intervalMinutes * 60 * 1000;
    this.timer = setInterval(() => {
      void this.tick();
    }, ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    const summary = this.db.getSessionSummary();
    if (!summary.configured || summary.status === "expired") {
      return;
    }

    this.running = true;
    try {
      const result = await this.client.checkSession(true);
      this.db.addAuditLog(
        "keepalive",
        "session_keepalive",
        result.authenticated ? "ok" : "error",
        result.authenticated
          ? `Sessão ativa (${result.summary.empresa?.razaoSocial ?? "ok"})`
          : result.summary.lastError ?? "Sessão expirada",
      );
    } catch (err) {
      this.db.addAuditLog(
        "keepalive",
        "session_keepalive",
        "error",
        err instanceof Error ? err.message : "Erro no keepalive",
      );
    } finally {
      this.running = false;
    }
  }
}
