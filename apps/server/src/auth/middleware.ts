import type { RequestHandler } from "express";
import type { UserProfileView, UserStore } from "./store.js";
import { extractBearerToken, hashBearerToken } from "./tokens.js";

export interface AuthContext {
  userId: string;
  tokenId: string;
  isEval: boolean;
  user: UserProfileView;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Reusable bearer-token middleware.
 * Resolves the authenticated user purely from the hashed token in the store;
 * caller-supplied user IDs in bodies, queries, or headers are never trusted.
 */
export function createRequireAuth(getUserStore: () => UserStore | null): RequestHandler {
  return async (req, res, next) => {
    const store = getUserStore();
    if (!store) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }

    const token = extractBearerToken(req.header("authorization"));
    if (!token) {
      res.status(401).json({ error: "Missing or malformed Authorization Bearer token" });
      return;
    }

    try {
      const resolved = await store.resolveAuthToken(hashBearerToken(token));
      if (!resolved) {
        res.status(401).json({ error: "Invalid or expired bearer token" });
        return;
      }

      req.auth = {
        userId: resolved.user.id,
        tokenId: resolved.tokenId,
        isEval: resolved.user.isEval,
        user: resolved.user,
      };
      next();
    } catch {
      // Never log the Authorization header or bearer token.
      res.status(500).json({ error: "Authentication check failed" });
    }
  };
}
