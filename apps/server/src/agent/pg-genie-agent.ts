import type pg from "pg";
import { GenieAgent, type GenieAgentConfig } from "./genie-agent.js";
import { InMemorySessionStore, type AgentSessionState } from "./session.js";

/** Vercel can route successive turns to different instances. Only the session
 * row is locked across a turn; the MCP requests use their own commerce pool. */
export class PgGenieAgent {
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: Omit<GenieAgentConfig, "sessions">,
  ) {}

  private async withSession<T>(userId: string, sessionId: string, run: (agent: GenieAgent) => T | Promise<T>) {
    const client = await this.pool.connect();
    const key = [userId, sessionId];
    try {
      await client.query("DELETE FROM genie_sessions WHERE expires_at <= NOW()");
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO genie_sessions (user_id, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", key);
      const { rows } = await client.query<{ state: Partial<AgentSessionState> }>(
        "SELECT state FROM genie_sessions WHERE user_id = $1 AND session_id = $2 FOR UPDATE", key);
      const sessions = new InMemorySessionStore();
      const state = sessions.getOrCreate(userId, sessionId);
      Object.assign(state, rows[0].state);
      const result = await run(new GenieAgent({ ...this.config, sessions }));
      // Match the planner's context window. Never persist the request or bearer token.
      state.history = state.history.slice(-8);
      await client.query(
        `UPDATE genie_sessions SET state = $3, expires_at = clock_timestamp() + INTERVAL '30 minutes'
         WHERE user_id = $1 AND session_id = $2`, [...key, state]);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  handleMessage(params: Parameters<GenieAgent["handleMessage"]>[0]) {
    return this.withSession(params.user.id, params.sessionId ?? params.user.id,
      agent => agent.handleMessage(params));
  }

  onOrderLimitEdited(userId: string, sessionId: string, limit: number | null) {
    return this.withSession(userId, sessionId, agent => agent.onOrderLimitEdited(userId, sessionId, limit));
  }
}
