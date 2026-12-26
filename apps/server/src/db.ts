import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = config.databaseUrl
  ? new Pool({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 10000,
    })
  : null;

export type DatabaseReason = "ok" | "not_configured" | "unreachable" | "migrations_pending";

export interface DatabaseHealth {
  status: "ready" | "unavailable";
  configured: boolean;
  connected: boolean;
  migrated: boolean;
  reason: DatabaseReason;
  message: string;
}

const DB_UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ECONNRESET",
  "EHOSTUNREACH",
  "57P03", // cannot_connect_now
  "42P01", // undefined_table (migrations pending)
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08006", // connection_failure
]);

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  // A stopped local PostgreSQL server may leave no Unix socket to connect to.
  if ("code" in err && err.code === "ENOENT" && "syscall" in err && err.syscall === "connect") {
    return true;
  }
  if ("code" in err && typeof err.code === "string" && DB_UNAVAILABLE_CODES.has(err.code)) {
    return true;
  }
  if (err instanceof Error && /connection terminated|connect econnrefused/i.test(err.message)) {
    return true;
  }
  return false;
}

export async function checkDatabaseHealth(): Promise<DatabaseHealth> {
  if (!pool) {
    return {
      status: "unavailable",
      configured: false,
      connected: false,
      migrated: false,
      reason: "not_configured",
      message: "Database is not configured",
    };
  }

  try {
    await pool.query("SELECT 1");
  } catch {
    // Never expose raw error codes, hostnames, or credentials in public health responses.
    return {
      status: "unavailable",
      configured: true,
      connected: false,
      migrated: false,
      reason: "unreachable",
      message: "Database is temporarily unavailable",
    };
  }

  try {
    const res = await pool.query<{
      users_table: string | null;
      profiles_table: string | null;
      tokens_table: string | null;
    }>(`
      SELECT
        to_regclass('public.users') AS users_table,
        to_regclass('public.profiles') AS profiles_table,
        to_regclass('public.auth_tokens') AS tokens_table
    `);
    const row = res.rows[0];
    const migrated = Boolean(row?.users_table && row?.profiles_table && row?.tokens_table);
    if (!migrated) {
      return {
        status: "unavailable",
        configured: true,
        connected: true,
        migrated: false,
        reason: "migrations_pending",
        message: "Database schema is not ready",
      };
    }

    return {
      status: "ready",
      configured: true,
      connected: true,
      migrated: true,
      reason: "ok",
      message: "ready",
    };
  } catch {
    return {
      status: "unavailable",
      configured: true,
      connected: true,
      migrated: false,
      reason: "migrations_pending",
      message: "Database schema is not ready",
    };
  }
}
