import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express, { type Express } from "express";
import type { AppConfig } from "./config.js";
import { AccountingClient, type FetchLike } from "./core/accounting-client.js";
import { SessionKeepalive } from "./core/keepalive.js";
import { AppDatabase } from "./db/database.js";
import { createApiRouter } from "./routes/api.js";
import { createInternalRouter } from "./routes/internal.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface CreatedApp {
  app: Express;
  db: AppDatabase;
  client: AccountingClient;
  keepalive: SessionKeepalive;
}

export function createApp(config: AppConfig, deps?: { fetchFn?: FetchLike }): CreatedApp {
  const db = new AppDatabase(config.databasePath, config.encryptionKey);
  const client = new AccountingClient({
    baseUrl: config.portalBaseUrl,
    db,
    fetchFn: deps?.fetchFn,
  });
  const keepalive = new SessionKeepalive(client, db, config.keepaliveIntervalMinutes);

  const app = express();
  app.disable("x-powered-by");
  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  // Public health endpoint (Dino Service Contract v1)
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", version: config.version });
  });

  // Internal Dino Service Contract v1 endpoints
  app.use("/internal", createInternalRouter(client, db, config));

  // Dashboard REST API (proxied under /apps/accounting/api/* by dino-mcp)
  app.use("/api", createApiRouter(client, db, config));

  // Static Dashboard UI
  const publicDir = path.resolve(__dirname, "../public");
  app.use(express.static(publicDir));

  return { app, db, client, keepalive };
}
