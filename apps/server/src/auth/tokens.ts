import { createHash, randomBytes } from "node:crypto";

/**
 * Generates an opaque 256-bit bearer token (returned once to the caller)
 * alongside its SHA-256 hash (stored in the database instead of the raw token).
 */
export function generateBearerToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashBearerToken(token) };
}

export function hashBearerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Strictly parses `Authorization: Bearer <token>`. */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const parts = authorizationHeader.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const [scheme, token] = parts;
  if (scheme.toLowerCase() !== "bearer" || !token) return null;
  return token;
}
