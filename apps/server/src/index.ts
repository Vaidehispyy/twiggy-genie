import cors from "cors";
import express from "express";
import { config } from "./config.js";
import { checkDatabaseHealth, pool } from "./db.js";

const app = express();

app.use(
  cors({
    origin: config.webOrigin,
  }),
);
app.use(express.json());

app.get("/health", async (_req, res) => {
  const database = await checkDatabaseHealth();
  res.json({
    status: "ok",
    service: "twiggy-genie-server",
    timestamp: new Date().toISOString(),
    database,
  });
});

const server = app.listen(config.port, () => {
  console.log(`Twiggy Genie server listening on http://localhost:${config.port}`);
});

async function shutdown() {
  server.close();
  if (pool) {
    await pool.end().catch(() => {});
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
