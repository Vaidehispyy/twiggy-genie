import pg from "pg";
import { GeminiPlanner } from "./agent/gemini-planner.js";
import { PgGenieAgent } from "./agent/pg-genie-agent.js";
import { GenieAgent } from "./agent/genie-agent.js";
import { InMemorySessionStore } from "./agent/session.js";
import { createApp } from "./app.js";
import { PgUserStore } from "./auth/store.js";
import { CartService } from "./commerce/cart-service.js";
import { PgCartStore } from "./commerce/cart-store.js";
import { CheckoutService } from "./commerce/checkout-service.js";
import { PgCheckoutStore } from "./commerce/checkout-store.js";
import { CommerceService } from "./commerce/service.js";
import { PgCatalogueStore } from "./commerce/store.js";
import { config } from "./config.js";
import { checkDatabaseHealth, pool } from "./db.js";

const catalogueStore = pool ? new PgCatalogueStore(pool) : null;
const cartStore = pool ? new PgCartStore(pool) : null;
const checkoutStore = pool ? new PgCheckoutStore(pool) : null;
const clock = () => new Date();

const hosted = process.env.VERCEL === "1";
const sessionPool = hosted && config.databaseUrl && config.geminiApiKey
  ? new pg.Pool({ connectionString: config.databaseUrl, max: 3, connectionTimeoutMillis: 10000 })
  : null;
const agentConfig = pool && config.geminiApiKey ? {
  mcpServerUrl: config.mcpServerUrl,
  planner: new GeminiPlanner(config.geminiApiKey, config.geminiModel),
} : null;
const genieAgent = !agentConfig ? null : sessionPool
  ? new PgGenieAgent(sessionPool, agentConfig)
  : new GenieAgent({ ...agentConfig, sessions: new InMemorySessionStore() });

const app = createApp({
  webOrigin: config.webOrigin,
  checkDatabaseHealth,
  userStore: pool ? new PgUserStore(pool) : null,
  commerceService: catalogueStore ? new CommerceService(catalogueStore, clock) : null,
  cartService: cartStore && catalogueStore ? new CartService(cartStore, catalogueStore, clock) : null,
  checkoutService:
    cartStore && checkoutStore && catalogueStore
      ? new CheckoutService(cartStore, checkoutStore, catalogueStore, clock)
      : null,
  genieAgent,
  chatConfigured: Boolean(config.geminiApiKey),
});

export default app;

if (!hosted) {
  const server = app.listen(config.port, () => {
    console.log(`Twiggy Genie server listening on http://localhost:${config.port}`);
  });
  async function shutdown() {
    server.close();
    await pool?.end().catch(() => {});
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
