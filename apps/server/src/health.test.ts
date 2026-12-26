import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "./app.js";
import type { UserStore } from "./auth/store.js";
import type { DatabaseHealth } from "./db.js";

async function withServer(
  dbHealth: DatabaseHealth,
  options: { chatConfigured: boolean; userStore: UserStore | null },
  run: (url: string) => Promise<void>,
) {
  const app = createApp({
    webOrigin: "http://localhost:3001",
    checkDatabaseHealth: async () => dbHealth,
    userStore: options.userStore,
    chatConfigured: options.chatConfigured,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(url);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("/health reports db ready + chat ready cleanly with no secrets", async () => {
  await withServer(
    { status: "ready", configured: true, connected: true, migrated: true, reason: "ok", message: "ready" },
    { chatConfigured: true, userStore: null },
    async (url) => {
      const body = await (await fetch(`${url}/health`)).json();
      assert.equal(body.database.status, "ready");
      assert.equal(body.database.reason, "ok");
      assert.equal(body.chat.status, "ready");
      assert.equal(body.chat.configured, true);
    },
  );
});

test("/health reports db ready + chat unconfigured independently and exposes no keys", async () => {
  await withServer(
    { status: "ready", configured: true, connected: true, migrated: true, reason: "ok", message: "ready" },
    { chatConfigured: false, userStore: null },
    async (url) => {
      const body = await (await fetch(`${url}/health`)).json();
      assert.equal(body.database.status, "ready");
      assert.equal(body.chat.status, "unavailable");
      assert.equal(body.chat.configured, false);
      assert.equal("geminiApiKey" in body.chat, false);
    },
  );
});

test("db unavailable returns safe /health and 503 on signup without exposing raw DB errors", async () => {
  const failingStore: UserStore = {
    async createUserWithProfile() {
      const err = Object.assign(new Error("connect ECONNREFUSED 10.0.0.99:5432"), { code: "ECONNREFUSED" });
      throw err;
    },
    async findCredentialsByEmail() {
      throw Object.assign(new Error("missing database socket"), { code: "ENOENT", syscall: "connect" });
    },
    async getUserProfile() {
      return null;
    },
    async updateProfile() {
      return null;
    },
    async createAuthToken() {
      return { tokenId: "x" };
    },
    async resolveAuthToken() {
      return null;
    },
    async revokeAuthToken() {},
  };

  await withServer(
    {
      status: "unavailable",
      configured: true,
      connected: false,
      migrated: false,
      reason: "unreachable",
      message: "Database is temporarily unavailable",
    },
    { chatConfigured: false, userStore: failingStore },
    async (url) => {
      const health = await (await fetch(`${url}/health`)).json();
      assert.equal(health.database.status, "unavailable");
      assert.equal(health.database.reason, "unreachable");
      assert.equal(JSON.stringify(health).includes("ECONNREFUSED"), false);

      // Even if DB goes down AFTER page load, signup returns clean 503
      const signup = await fetch(`${url}/api/auth/signup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "asha@example.com",
          password: "strong-password-123",
          city: "Bengaluru",
          diet: "veg",
        }),
      });
      assert.equal(signup.status, 503);
      const body = await signup.json();
      assert.equal(body.error, "Account creation is temporarily unavailable. Try again.");
      assert.equal(JSON.stringify(body).includes("10.0.0.99"), false);

      const login = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "test@example.com", password: crypto.randomUUID() }),
      });
      assert.equal(login.status, 503);
      assert.deepEqual(await login.json(), { error: "Sign-in is temporarily unavailable. Try again." });
    },
  );
});

test("/health reports migrations_pending distinctly when connected but tables missing", async () => {
  await withServer(
    {
      status: "unavailable",
      configured: true,
      connected: true,
      migrated: false,
      reason: "migrations_pending",
      message: "Database schema is not ready",
    },
    { chatConfigured: false, userStore: null },
    async (url) => {
      const body = await (await fetch(`${url}/health`)).json();
      assert.equal(body.database.status, "unavailable");
      assert.equal(body.database.connected, true);
      assert.equal(body.database.migrated, false);
      assert.equal(body.database.reason, "migrations_pending");
    },
  );
});
