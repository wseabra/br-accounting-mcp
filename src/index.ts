import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, db, keepalive } = createApp(config);

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(
    `[br-accounting-mcp] v${config.version} listening on http://0.0.0.0:${config.port} (readOnly=${config.readOnly}, keepalive=${config.keepaliveIntervalMinutes}m)`,
  );
  keepalive.start();
});

function shutdown(signal: string): void {
  console.log(`[br-accounting-mcp] received ${signal}, shutting down...`);
  keepalive.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
