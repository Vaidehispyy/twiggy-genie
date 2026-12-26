import { GeminiPlanner } from "./agent/gemini-planner.js";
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
const sessionStore = new InMemorySessionStore();
const clock = () => new Date();

const genieAgent =
  pool && config.geminiApiKey
    ? new GenieAgent({
        mcpServerUrl: config.mcpServerUrl,
        planner: new GeminiPlanner(config.geminiApiKey, config.geminiModel),
        sessions: sessionStore,
      })
    : null;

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

const server = app.listen(config.port, () => {
  console.log(`Twiggy Genie server listening on http://localhost:${config.port}`);
});

async function shutdown() {
  server.close();
  if (pool) {
    await pool.end().catch(() => {});
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
