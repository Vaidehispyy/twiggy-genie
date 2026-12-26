import assert from "node:assert/strict";
import { once } from "node:events";
import pg from "pg";
import { createApp } from "../apps/server/src/app.ts";
import { PgUserStore } from "../apps/server/src/auth/store.ts";
import { GenieAgent } from "../apps/server/src/agent/genie-agent.ts";
import { GeminiPlanner } from "../apps/server/src/agent/gemini-planner.ts";
import { InMemorySessionStore } from "../apps/server/src/agent/session.ts";
import { config } from "../apps/server/src/config.ts";
import { checkDatabaseHealth } from "../apps/server/src/db.ts";

// Isolate the fault to this test's chat endpoint. Auth, first generation and MCP are real.
export async function withFollowUpOutage(run, failSearch = false) {
  assert.ok(config.databaseUrl && config.geminiApiKey, "Local database and Gemini configuration required");
  const requestPool = new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 2000 });
  const live = new GeminiPlanner(config.geminiApiKey, config.geminiModel);
  let failures = 0;
  const agent = new GenieAgent({
    mcpServerUrl: "http://127.0.0.1:4000/mcp",
    sessions: new InMemorySessionStore(),
    callToolOverride: failSearch ? async (client, call) => {
      if (call.name === "search_restaurants") {
        failures++;
        throw new Error("Simulated MCP search outage");
      }
      return client.callTool(call);
    } : undefined,
    planner: {
      nextStep(input) {
        if (input.turnResults.some(t => t.toolName === "search_restaurants" && !t.isError)) {
          failures++;
          throw Object.assign(new Error("Simulated follow-up outage"), { status: 503 });
        }
        return live.nextStep(input);
      },
    },
  });
  const server = createApp({
    webOrigin: "http://localhost:3001", userStore: new PgUserStore(requestPool),
    checkDatabaseHealth, genieAgent: agent,
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    await run(`http://127.0.0.1:${server.address().port}/api/chat/stream`);
    assert.equal(failures, 1, "Expected exactly one injected failure");
  } finally {
    server.close();
    await requestPool.end();
  }
}
