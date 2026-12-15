import dotenv from "dotenv";

dotenv.config();

export interface AppConfig {
  port: number;
  databasePath: string;
  encryptionKey: string;
  internalApiToken: string;
  dashboardPassword: string;
  portalBaseUrl: string;
  keepaliveIntervalMinutes: number;
  readOnly: boolean;
  version: string;
}

export function loadConfig(): AppConfig {
  const port = Number(process.env.PORT || 3000);
  const keepaliveRaw = process.env.KEEPALIVE_INTERVAL_MINUTES;
  const keepaliveIntervalMinutes =
    keepaliveRaw !== undefined && keepaliveRaw.trim() !== "" ? Number(keepaliveRaw) : 20;

  return {
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    databasePath: process.env.DATABASE_PATH || "./data/accounting.db",
    encryptionKey: process.env.ENCRYPTION_KEY || "",
    internalApiToken: process.env.INTERNAL_API_TOKEN || "",
    dashboardPassword: process.env.DASHBOARD_PASSWORD || "",
    portalBaseUrl: (process.env.ACCOUNTING_BASE_URL || "https://app.accounting.example.com").replace(
      /\/+$/,
      "",
    ),
    keepaliveIntervalMinutes:
      Number.isFinite(keepaliveIntervalMinutes) && keepaliveIntervalMinutes >= 0
        ? keepaliveIntervalMinutes
        : 20,
    readOnly: String(process.env.READ_ONLY || "false").toLowerCase() === "true",
    version: "0.1.0",
  };
}
