import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

// Load repo-root .env if present; never override explicitly provided env vars.
dotenv.config({ path: path.join(repoRoot, ".env") });

function parsePort(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback;
}

export const config = {
  port: parsePort(process.env.PORT, 4000),
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3001",
  databaseUrl: process.env.DATABASE_URL?.trim() || null,
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || null,
  geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash",
  mcpServerUrl:
    process.env.MCP_SERVER_URL?.trim() || `http://127.0.0.1:${parsePort(process.env.PORT, 4000)}/mcp`,
};
