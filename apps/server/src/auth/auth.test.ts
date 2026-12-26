import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "../app.js";
import { AUTH_TOKEN_TTL_MS, paiseToRupees } from "../domain/constants.js";
import {
  DuplicateEmailError,
  type CreateUserInput,
  type ResolvedAuthToken,
  type StoredUserCredentials,
  type UpdateProfileInput,
  type UserProfileView,
  type UserStore,
} from "./store.js";

/** In-memory UserStore strictly for HTTP route tests when PostgreSQL is unavailable. */
class MemoryUserStore implements UserStore {
  private users = new Map<string, { creds: StoredUserCredentials; profile: UserProfileView }>();
  private emails = new Map<string, string>();
  private tokens = new Map<string, { id: string; userId: string; expiresAt: number; revoked: boolean }>();

  async createUserWithProfile(input: CreateUserInput): Promise<UserProfileView> {
    if (this.emails.has(input.email)) throw new DuplicateEmailError();
    const id = randomUUID();
    const profile: UserProfileView = {
      id,
      email: input.email,
      isEval: input.isEval,
      name: input.name,
      address: input.address,
      city: input.city,
      diet: input.diet,
      allergens: [...input.allergens],
      defaultBudgetPaise: input.defaultBudgetPaise,
      defaultBudgetRupees:
        input.defaultBudgetPaise === null ? null : paiseToRupees(input.defaultBudgetPaise),
    };
    this.users.set(id, {
      creds: { id, email: input.email, passwordHash: input.passwordHash, isEval: input.isEval },
      profile,
    });
    this.emails.set(input.email, id);
    return profile;
  }

  async findCredentialsByEmail(email: string): Promise<StoredUserCredentials | null> {
    const id = this.emails.get(email);
    return id ? (this.users.get(id)?.creds ?? null) : null;
  }

  async getUserProfile(userId: string): Promise<UserProfileView | null> {
    return this.users.get(userId)?.profile ?? null;
  }

  async updateProfile(userId: string, patch: UpdateProfileInput): Promise<UserProfileView | null> {
    const entry = this.users.get(userId);
    if (!entry) return null;
    if (patch.name !== undefined) entry.profile.name = patch.name;
    if (patch.address !== undefined) entry.profile.address = patch.address;
    if (patch.city !== undefined) entry.profile.city = patch.city;
    if (patch.diet !== undefined) entry.profile.diet = patch.diet;
    if (patch.allergens !== undefined) entry.profile.allergens = [...patch.allergens];
    if (patch.defaultBudgetPaise !== undefined) {
      entry.profile.defaultBudgetPaise = patch.defaultBudgetPaise;
      entry.profile.defaultBudgetRupees =
        patch.defaultBudgetPaise === null ? null : paiseToRupees(patch.defaultBudgetPaise);
    }
    return { ...entry.profile };
  }

  async createAuthToken(
    userId: string,
    tokenHash: string,
    expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_MS),
  ): Promise<{ tokenId: string }> {
    const id = randomUUID();
    this.tokens.set(tokenHash, { id, userId, expiresAt: expiresAt.getTime(), revoked: false });
    return { tokenId: id };
  }

  async resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null> {
    const token = this.tokens.get(tokenHash);
    if (!token || token.revoked || token.expiresAt <= Date.now()) return null;
    const entry = this.users.get(token.userId);
    if (!entry) return null;
    return { tokenId: token.id, user: { ...entry.profile } };
  }

  async revokeAuthToken(tokenId: string): Promise<void> {
    for (const token of this.tokens.values()) {
      if (token.id === tokenId) token.revoked = true;
    }
  }

  countUsers(): number {
    return this.users.size;
  }
}

const memoryStore = new MemoryUserStore();
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let baseUrl = "";

before(async () => {
  const app = createApp({
    webOrigin: "http://localhost:3001",
    checkDatabaseHealth: async () => ({
      status: "unavailable",
      configured: false,
      connected: false,
      migrated: false,
      reason: "not_configured",
      message: "Database is not configured",
    }),
    userStore: memoryStore,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("ordinary signup, duplicate email guard, login, profile edit, user isolation, and logout", async () => {
  const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "Asha@Example.com",
      password: "correct horse battery staple",
      name: "Asha",
      address: "12 MG Road",
      city: "bengaluru",
      diet: "eggetarian",
      allergens: ["Peanut", "peanut"],
      budget: 400,
    }),
  });
  assert.equal(signupRes.status, 201);
  const signupBody = await signupRes.json();
  assert.ok(typeof signupBody.token === "string" && signupBody.token.length >= 32);
  assert.equal(signupBody.user.email, "asha@example.com");
  assert.equal(signupBody.user.city, "Bengaluru");
  assert.equal(signupBody.user.diet, "eggetarian");
  assert.deepEqual(signupBody.user.allergens, ["peanut"]);
  assert.equal(signupBody.user.defaultBudgetPaise, 40000);
  assert.equal(signupBody.user.defaultBudgetRupees, 400);
  assert.equal("passwordHash" in signupBody.user, false);

  const dupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "asha@example.com",
      password: "another password",
      city: "Bengaluru",
      diet: "veg",
    }),
  });
  assert.equal(dupRes.status, 409);

  // Second user to verify caller-supplied userId is ignored on PATCH /api/profile
  const otherRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "ravi@example.com",
      password: "another strong password",
      city: "Pune",
      diet: "nonveg",
    }),
  });
  assert.equal(otherRes.status, 201);
  const otherBody = await otherRes.json();

  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "asha@example.com", password: "wrong" }),
  });
  assert.equal(badLogin.status, 401);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "asha@example.com", password: "correct horse battery staple" }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.user.id, signupBody.user.id);
  assert.notEqual(loginBody.token, signupBody.token);

  const patchRes = await fetch(`${baseUrl}/api/profile`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${loginBody.token}`,
    },
    body: JSON.stringify({
      userId: otherBody.user.id,
      diet: "jain",
      city: "Mumbai",
      budget: 550,
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.user.id, signupBody.user.id);
  assert.equal(patchBody.user.diet, "jain");
  assert.equal(patchBody.user.city, "Mumbai");
  assert.equal(patchBody.user.defaultBudgetPaise, 55000);

  // Confirm Ravi's profile was untouched
  const otherProfile = await fetch(`${baseUrl}/api/profile`, {
    headers: { authorization: `Bearer ${otherBody.token}` },
  });
  assert.equal(otherProfile.status, 200);
  assert.equal((await otherProfile.json()).user.diet, "nonveg");

  // Logout revokes only the presented token
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${loginBody.token}` },
  });
  assert.equal(logoutRes.status, 204);

  const afterLogout = await fetch(`${baseUrl}/api/profile`, {
    headers: { authorization: `Bearer ${loginBody.token}` },
  });
  assert.equal(afterLogout.status, 401);
});

test("two identical POST /api/eval/token requests create two distinct isolated users", async () => {
  const payload = {
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  };

  const res1 = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const res2 = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  assert.equal(res1.status, 201);
  assert.equal(res2.status, 201);

  const body1 = await res1.json();
  const body2 = await res2.json();

  assert.deepEqual(Object.keys(body1), ["token"]);
  assert.deepEqual(Object.keys(body2), ["token"]);
  assert.notEqual(body1.token, body2.token);

  const prof1Res = await fetch(`${baseUrl}/api/profile`, {
    headers: { authorization: `Bearer ${body1.token}` },
  });
  const prof2Res = await fetch(`${baseUrl}/api/profile`, {
    headers: { authorization: `Bearer ${body2.token}` },
  });
  assert.equal(prof1Res.status, 200);
  assert.equal(prof2Res.status, 200);

  const prof1 = (await prof1Res.json()).user;
  const prof2 = (await prof2Res.json()).user;

  assert.notEqual(prof1.id, prof2.id);
  for (const prof of [prof1, prof2]) {
    assert.equal(prof.isEval, true);
    assert.equal(prof.address, null);
    assert.equal(prof.city, "Bengaluru");
    assert.equal(prof.diet, "veg");
    assert.deepEqual(prof.allergens, ["peanut"]);
    assert.equal(prof.defaultBudgetPaise, 50000);
    assert.equal(prof.defaultBudgetRupees, 500);
  }

  // Check C: Update user A's budget from ₹500 to ₹350; verify user B still has ₹500
  const patchA = await fetch(`${baseUrl}/api/profile`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${body1.token}`,
    },
    body: JSON.stringify({ budget: 350 }),
  });
  assert.equal(patchA.status, 200);
  const patchedA = (await patchA.json()).user;
  assert.equal(patchedA.defaultBudgetRupees, 350);
  assert.equal(patchedA.defaultBudgetPaise, 35000);

  const prof2AgainRes = await fetch(`${baseUrl}/api/profile`, {
    headers: { authorization: `Bearer ${body2.token}` },
  });
  assert.equal(prof2AgainRes.status, 200);
  const prof2Again = (await prof2AgainRes.json()).user;
  assert.equal(prof2Again.defaultBudgetRupees, 500);
  assert.equal(prof2Again.defaultBudgetPaise, 50000);
});

test("rejects malformed eval profiles and missing or invalid bearer tokens", async () => {
  const usersBefore = memoryStore.countUsers();
  const cases = [
    {},
    { diet: "vegan", allergens: [], city: "Bengaluru", budget: 500 },
    { diet: "veg", allergens: "peanut", city: "Bengaluru", budget: 500 },
    { diet: "veg", allergens: [], city: "Atlantis", budget: 500 },
    { diet: "veg", allergens: [], city: "Bengaluru", budget: -50 },
  ];

  for (const body of cases) {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.error, "Validation failed");
    assert.ok(Array.isArray(json.details) && json.details.length > 0);
  }
  // Confirm zero partial or invalid users were created
  assert.equal(memoryStore.countUsers(), usersBefore);

  assert.equal((await fetch(`${baseUrl}/api/profile`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/api/profile`, { headers: { authorization: "Basic abc" } })).status,
    401,
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/profile`, { headers: { authorization: "Bearer not-a-token" } })).status,
    401,
  );
});
