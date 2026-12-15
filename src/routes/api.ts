import express, { type Router } from "express";
import type { AppConfig } from "../config.js";
import type { AccountingClient } from "../core/accounting-client.js";
import { extractUserAgentFromCurl, parseCookieInput } from "../core/cookie-jar.js";
import { timingSafeEqualStr } from "../core/crypto.js";
import type { AppDatabase } from "../db/database.js";
import { buildAccountingManifest } from "./internal.js";

export function createApiRouter(
  client: AccountingClient,
  db: AppDatabase,
  config: AppConfig,
): Router {
  const router = express.Router();

  // Optional standalone password guard (dino-mcp already protects /apps/accounting/*)
  router.use((req, res, next) => {
    if (!config.dashboardPassword) {
      next();
      return;
    }
    const provided = req.header("x-dashboard-password") || "";
    if (!provided || !timingSafeEqualStr(provided, config.dashboardPassword)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });

  router.get("/status", (_req, res) => {
    const manifest = buildAccountingManifest(config);
    res.json({
      service: {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        readOnly: config.readOnly,
        keepaliveIntervalMinutes: config.keepaliveIntervalMinutes,
        portalBaseUrl: config.portalBaseUrl,
      },
      session: db.getSessionSummary(),
    });
  });

  router.get("/tools", (_req, res) => {
    const manifest = buildAccountingManifest(config);
    res.json({ tools: manifest.tools, readOnly: manifest.readOnly });
  });

  router.get("/audit", (req, res) => {
    const limit = Number(req.query.limit || 30);
    res.json({ entries: db.listAuditLogs(Number.isFinite(limit) ? limit : 30) });
  });

  /**
   * Saves an accounting portal login cookie (raw Cookie header, cURL command, or JSON cookie array),
   * encrypts it at rest (AES-256-GCM), and validates immediately against /api/plataforma/dadosempresa/get.
   */
  router.post("/session/cookie", async (req, res) => {
    const body = (req.body || {}) as {
      cookie?: unknown;
      userAgent?: unknown;
      skipValidation?: unknown;
    };
    if (typeof body.cookie !== "string" || !body.cookie.trim()) {
      res.status(400).json({ error: "Campo 'cookie' é obrigatório." });
      return;
    }

    try {
      let allowedHost: string | undefined;
      try {
        allowedHost = new URL(config.portalBaseUrl).hostname;
      } catch {
        // ignore invalid URL
      }
      const jar = parseCookieInput(body.cookie, allowedHost);
      // Session cookies may be bound strictly to the exact browser User-Agent string
      const resolvedUserAgent =
        (typeof body.userAgent === "string" && body.userAgent.trim()) ||
        extractUserAgentFromCurl(body.cookie) ||
        req.header("user-agent") ||
        null;
      db.saveCookieJar(jar, "active", resolvedUserAgent);

      if (body.skipValidation === true) {
        db.addAuditLog("dashboard", "save_cookie", "ok", `${Object.keys(jar).length} cookies salvos (sem validação)`);
        res.json({ ok: true, authenticated: null, session: db.getSessionSummary() });
        return;
      }

      const checked = await client.checkSession(false);
      db.addAuditLog(
        "dashboard",
        "save_cookie",
        checked.authenticated ? "ok" : "error",
        checked.authenticated
          ? `Sessão validada (${checked.summary.empresa?.razaoSocial ?? "ok"})`
          : checked.summary.lastError ?? "Cookie salvo, mas validação falhou",
      );

      res.json({
        ok: checked.authenticated,
        authenticated: checked.authenticated,
        session: checked.summary,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao processar cookie";
      db.addAuditLog("dashboard", "save_cookie", "error", message);
      res.status(400).json({ error: message });
    }
  });

  router.post("/session/check", async (_req, res) => {
    const checked = await client.checkSession(false);
    db.addAuditLog(
      "dashboard",
      "check_session",
      checked.authenticated ? "ok" : "error",
      checked.authenticated
        ? `Sessão ativa (${checked.summary.empresa?.razaoSocial ?? "ok"})`
        : checked.summary.lastError ?? "Sessão inativa",
    );
    res.json({
      ok: checked.authenticated,
      authenticated: checked.authenticated,
      session: checked.summary,
    });
  });

  router.delete("/session", (_req, res) => {
    db.clearSession();
    db.addAuditLog("dashboard", "clear_session", "ok", "Sessão e cookies removidos");
    res.json({ ok: true, session: db.getSessionSummary() });
  });

  return router;
}
