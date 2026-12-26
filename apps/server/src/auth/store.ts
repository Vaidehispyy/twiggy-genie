import { randomUUID } from "node:crypto";
import type pg from "pg";
import { AUTH_TOKEN_TTL_MS, type Diet, paiseToRupees } from "../domain/constants.js";

export interface UserProfileView {
  id: string;
  email: string;
  isEval: boolean;
  name: string | null;
  address: string | null;
  city: string;
  diet: Diet;
  allergens: string[];
  defaultBudgetPaise: number | null;
  defaultBudgetRupees: number | null;
}

export interface StoredUserCredentials {
  id: string;
  email: string;
  passwordHash: string | null;
  isEval: boolean;
}

export interface CreateUserInput {
  email: string;
  passwordHash: string | null;
  isEval: boolean;
  name: string | null;
  address: string | null;
  city: string;
  diet: Diet;
  allergens: string[];
  defaultBudgetPaise: number | null;
}

export interface UpdateProfileInput {
  name?: string | null;
  address?: string | null;
  city?: string;
  diet?: Diet;
  allergens?: string[];
  defaultBudgetPaise?: number | null;
}

export interface ResolvedAuthToken {
  tokenId: string;
  user: UserProfileView;
}

export interface UserStore {
  createUserWithProfile(input: CreateUserInput): Promise<UserProfileView>;
  findCredentialsByEmail(email: string): Promise<StoredUserCredentials | null>;
  getUserProfile(userId: string): Promise<UserProfileView | null>;
  updateProfile(userId: string, patch: UpdateProfileInput): Promise<UserProfileView | null>;
  createAuthToken(userId: string, tokenHash: string, expiresAt?: Date): Promise<{ tokenId: string }>;
  resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null>;
  revokeAuthToken(tokenId: string): Promise<void>;
}

interface JoinedUserProfileRow {
  id: string;
  email: string;
  is_eval: boolean;
  name: string | null;
  address: string | null;
  city: string;
  diet: Diet;
  allergens: string[];
  default_budget_paise: number | null;
}

function mapUserProfileRow(row: JoinedUserProfileRow): UserProfileView {
  return {
    id: row.id,
    email: row.email,
    isEval: row.is_eval,
    name: row.name,
    address: row.address,
    city: row.city,
    diet: row.diet,
    allergens: row.allergens,
    defaultBudgetPaise: row.default_budget_paise,
    defaultBudgetRupees:
      row.default_budget_paise === null ? null : paiseToRupees(row.default_budget_paise),
  };
}

export class DuplicateEmailError extends Error {
  constructor() {
    super("An account with this email already exists");
    this.name = "DuplicateEmailError";
  }
}

export class PgUserStore implements UserStore {
  constructor(private readonly pool: pg.Pool) {}

  async createUserWithProfile(input: CreateUserInput): Promise<UserProfileView> {
    const client = await this.pool.connect();
    const userId = randomUUID();

    try {
      await client.query("BEGIN");
      await client.query(
        `
        INSERT INTO users (id, email, password_hash, is_eval)
        VALUES ($1, $2, $3, $4)
        `,
        [userId, input.email, input.passwordHash, input.isEval],
      );
      await client.query(
        `
        INSERT INTO profiles (user_id, name, address, city, diet, allergens, default_budget_paise)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          userId,
          input.name,
          input.address,
          input.city,
          input.diet,
          input.allergens,
          input.defaultBudgetPaise,
        ],
      );
      await client.query("COMMIT");

      return {
        id: userId,
        email: input.email,
        isEval: input.isEval,
        name: input.name,
        address: input.address,
        city: input.city,
        diet: input.diet,
        allergens: input.allergens,
        defaultBudgetPaise: input.defaultBudgetPaise,
        defaultBudgetRupees:
          input.defaultBudgetPaise === null ? null : paiseToRupees(input.defaultBudgetPaise),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err && typeof err === "object" && "code" in err && err.code === "23505") {
        throw new DuplicateEmailError();
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async findCredentialsByEmail(email: string): Promise<StoredUserCredentials | null> {
    const result = await this.pool.query<{
      id: string;
      email: string;
      password_hash: string | null;
      is_eval: boolean;
    }>(
      `SELECT id, email, password_hash, is_eval FROM users WHERE email = $1 LIMIT 1`,
      [email],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      isEval: row.is_eval,
    };
  }

  async getUserProfile(userId: string): Promise<UserProfileView | null> {
    const result = await this.pool.query<JoinedUserProfileRow>(
      `
      SELECT
        u.id,
        u.email,
        u.is_eval,
        p.name,
        p.address,
        p.city,
        p.diet,
        p.allergens,
        p.default_budget_paise
      FROM users u
      JOIN profiles p ON p.user_id = u.id
      WHERE u.id = $1
      LIMIT 1
      `,
      [userId],
    );
    const row = result.rows[0];
    return row ? mapUserProfileRow(row) : null;
  }

  async updateProfile(userId: string, patch: UpdateProfileInput): Promise<UserProfileView | null> {
    const assignments: string[] = [];
    const values: unknown[] = [];

    const push = (column: string, value: unknown) => {
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
    };

    if (patch.name !== undefined) push("name", patch.name);
    if (patch.address !== undefined) push("address", patch.address);
    if (patch.city !== undefined) push("city", patch.city);
    if (patch.diet !== undefined) push("diet", patch.diet);
    if (patch.allergens !== undefined) push("allergens", patch.allergens);
    if (patch.defaultBudgetPaise !== undefined) {
      push("default_budget_paise", patch.defaultBudgetPaise);
    }

    if (assignments.length === 0) {
      return this.getUserProfile(userId);
    }

    values.push(userId);
    const updated = await this.pool.query(
      `
      UPDATE profiles
      SET ${assignments.join(", ")}, updated_at = NOW()
      WHERE user_id = $${values.length}
      `,
      values,
    );
    if (updated.rowCount === 0) return null;
    return this.getUserProfile(userId);
  }

  async createAuthToken(
    userId: string,
    tokenHash: string,
    expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_MS),
  ): Promise<{ tokenId: string }> {
    const tokenId = randomUUID();
    await this.pool.query(
      `
      INSERT INTO auth_tokens (id, user_id, token_hash, expires_at)
      VALUES ($1, $2, $3, $4)
      `,
      [tokenId, userId, tokenHash, expiresAt.toISOString()],
    );
    return { tokenId };
  }

  async resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null> {
    const result = await this.pool.query<JoinedUserProfileRow & { token_id: string }>(
      `
      SELECT
        t.id AS token_id,
        u.id,
        u.email,
        u.is_eval,
        p.name,
        p.address,
        p.city,
        p.diet,
        p.allergens,
        p.default_budget_paise
      FROM auth_tokens t
      JOIN users u ON u.id = t.user_id
      JOIN profiles p ON p.user_id = u.id
      WHERE t.token_hash = $1
        AND t.revoked_at IS NULL
        AND t.expires_at > NOW()
      LIMIT 1
      `,
      [tokenHash],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      tokenId: row.token_id,
      user: mapUserProfileRow(row),
    };
  }

  async revokeAuthToken(tokenId: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`,
      [tokenId],
    );
  }
}
