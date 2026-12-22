import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = config.databaseUrl
  ? new Pool({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 2000,
    })
  : null;

export interface DatabaseHealth {
  configured: boolean;
  connected: boolean;
  message: string;
}

export async function checkDatabaseHealth(): Promise<DatabaseHealth> {
  if (!pool) {
    return {
      configured: false,
      connected: false,
      message: "DATABASE_URL is not set",
    };
  }

  try {
    await pool.query("SELECT 1");
    return {
      configured: true,
      connected: true,
      message: "ok",
    };
  } catch (err) {
    // Return only the error code or a generic message so credentials never leak.
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "CONNECTION_ERROR";
    return {
      configured: true,
      connected: false,
      message: `Unable to reach PostgreSQL (${code})`,
    };
  }
}
