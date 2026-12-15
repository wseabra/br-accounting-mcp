import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { decryptSecret, encryptSecret, resolveEncryptionKey } from "../core/crypto.js";
import { listCookieNames, type CookieJar } from "../core/cookie-jar.js";
import type { AuditLogEntry, CompanyInfo, SessionStatus, SessionSummary } from "../types.js";

interface SessionRow {
  id: number;
  cookie_enc: string | null;
  cookie_names_json: string;
  cookie_count: number;
  user_agent: string | null;
  status: string;
  empresa_json: string | null;
  updated_at: string | null;
  last_checked_at: string | null;
  last_keepalive_at: string | null;
  last_error: string | null;
}

export class AppDatabase {
  private readonly db: DatabaseSync;
  private readonly encryptionKey: Buffer;

  constructor(databasePath: string, encryptionKey: string) {
    if (databasePath !== ":memory:") {
      fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    this.encryptionKey = resolveEncryptionKey(encryptionKey, databasePath);
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS portal_session (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cookie_enc TEXT,
        cookie_names_json TEXT NOT NULL DEFAULT '[]',
        cookie_count INTEGER NOT NULL DEFAULT 0,
        user_agent TEXT,
        status TEXT NOT NULL DEFAULT 'unconfigured',
        empresa_json TEXT,
        updated_at TEXT,
        last_checked_at TEXT,
        last_keepalive_at TEXT,
        last_error TEXT
      );

      INSERT OR IGNORE INTO portal_session (id, status) VALUES (1, 'unconfigured');

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT
      );
    `);

    // Non-destructive migration for databases created before user_agent was added
    try {
      this.db.exec("ALTER TABLE portal_session ADD COLUMN user_agent TEXT;");
    } catch {
      // Column already exists
    }
  }

  close(): void {
    this.db.close();
  }

  getCookieJar(): CookieJar | null {
    const row = this.db
      .prepare("SELECT cookie_enc FROM portal_session WHERE id = 1")
      .get() as { cookie_enc: string | null } | undefined;
    if (!row?.cookie_enc) return null;
    const raw = decryptSecret(row.cookie_enc, this.encryptionKey);
    return JSON.parse(raw) as CookieJar;
  }

  getUserAgent(): string | null {
    const row = this.db
      .prepare("SELECT user_agent FROM portal_session WHERE id = 1")
      .get() as { user_agent: string | null } | undefined;
    return row?.user_agent || null;
  }

  saveCookieJar(jar: CookieJar, status: SessionStatus = "active", userAgent?: string | null): void {
    const now = new Date().toISOString();
    const names = listCookieNames(jar);
    const enc = encryptSecret(JSON.stringify(jar), this.encryptionKey);
    const cleanUa = userAgent && userAgent.trim() ? userAgent.trim().slice(0, 512) : null;
    this.db
      .prepare(
        `UPDATE portal_session
         SET cookie_enc = ?,
             cookie_names_json = ?,
             cookie_count = ?,
             user_agent = COALESCE(?, user_agent),
             status = ?,
             updated_at = ?,
             last_error = NULL
         WHERE id = 1`,
      )
      .run(enc, JSON.stringify(names), names.length, cleanUa, status, now);
  }

  updateCookieJarOnly(jar: CookieJar): void {
    const names = listCookieNames(jar);
    const enc = encryptSecret(JSON.stringify(jar), this.encryptionKey);
    this.db
      .prepare(
        `UPDATE portal_session
         SET cookie_enc = ?,
             cookie_names_json = ?,
             cookie_count = ?
         WHERE id = 1`,
      )
      .run(enc, JSON.stringify(names), names.length);
  }

  recordCheckResult(params: {
    status: SessionStatus;
    empresa?: CompanyInfo | null;
    error?: string | null;
    isKeepalive?: boolean;
  }): void {
    const now = new Date().toISOString();
    const empresaJson =
      params.empresa !== undefined ? (params.empresa ? JSON.stringify(params.empresa) : null) : undefined;

    if (empresaJson !== undefined) {
      this.db
        .prepare(
          `UPDATE portal_session
           SET status = ?,
               empresa_json = ?,
               last_checked_at = ?,
               last_keepalive_at = CASE WHEN ? = 1 THEN ? ELSE last_keepalive_at END,
               last_error = ?
           WHERE id = 1`,
        )
        .run(
          params.status,
          empresaJson,
          now,
          params.isKeepalive ? 1 : 0,
          now,
          params.error ?? null,
        );
    } else {
      this.db
        .prepare(
          `UPDATE portal_session
           SET status = ?,
               last_checked_at = ?,
               last_keepalive_at = CASE WHEN ? = 1 THEN ? ELSE last_keepalive_at END,
               last_error = ?
           WHERE id = 1`,
        )
        .run(params.status, now, params.isKeepalive ? 1 : 0, now, params.error ?? null);
    }
  }

  clearSession(): void {
    this.db
      .prepare(
        `UPDATE portal_session
         SET cookie_enc = NULL,
             cookie_names_json = '[]',
             cookie_count = 0,
             user_agent = NULL,
             status = 'unconfigured',
             empresa_json = NULL,
             updated_at = NULL,
             last_checked_at = NULL,
             last_keepalive_at = NULL,
             last_error = NULL
         WHERE id = 1`,
      )
      .run();
  }

  getSessionSummary(): SessionSummary {
    const row = this.db
      .prepare("SELECT * FROM portal_session WHERE id = 1")
      .get() as SessionRow | undefined;

    if (!row) {
      return {
        configured: false,
        status: "unconfigured",
        cookieCount: 0,
        cookieNames: [],
        userAgent: null,
        empresa: null,
        updatedAt: null,
        lastCheckedAt: null,
        lastKeepaliveAt: null,
        lastError: null,
      };
    }

    let cookieNames: string[] = [];
    try {
      cookieNames = JSON.parse(row.cookie_names_json) as string[];
    } catch {
      cookieNames = [];
    }

    let empresa: CompanyInfo | null = null;
    if (row.empresa_json) {
      try {
        empresa = JSON.parse(row.empresa_json) as CompanyInfo;
      } catch {
        empresa = null;
      }
    }

    return {
      configured: Boolean(row.cookie_enc && row.cookie_count > 0),
      status: row.status as SessionStatus,
      cookieCount: row.cookie_count,
      cookieNames,
      userAgent: row.user_agent ?? null,
      empresa,
      updatedAt: row.updated_at,
      lastCheckedAt: row.last_checked_at,
      lastKeepaliveAt: row.last_keepalive_at,
      lastError: row.last_error,
    };
  }

  addAuditLog(
    source: "mcp" | "dashboard" | "keepalive",
    action: string,
    status: "ok" | "error",
    detail?: string,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO audit_log (timestamp, source, action, status, detail) VALUES (?, ?, ?, ?, ?)",
      )
      .run(now, source, action, status, detail ?? null);

    // Keep only the latest 200 entries
    this.db
      .prepare(
        "DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT 200)",
      )
      .run();
  }

  listAuditLogs(limit = 50): AuditLogEntry[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .prepare("SELECT id, timestamp, source, action, status, detail FROM audit_log ORDER BY id DESC LIMIT ?")
      .all(safeLimit) as unknown as AuditLogEntry[];
  }
}
