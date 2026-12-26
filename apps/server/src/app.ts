import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import { z } from "zod";
import type { GenieAgent } from "./agent/genie-agent.js";
import { createRequireAuth } from "./auth/middleware.js";
import { DuplicateEmailError, type UserStore } from "./auth/store.js";
import { extractBearerToken, generateBearerToken } from "./auth/tokens.js";
import {
  evalTokenSchema,
  formatZodError,
  loginSchema,
  signupSchema,
  updateProfileSchema,
} from "./auth/validation.js";
import { CartError, type CartService } from "./commerce/cart-service.js";
import { CheckoutError, type CheckoutService } from "./commerce/checkout-service.js";
import type { CommerceService } from "./commerce/service.js";
import { rupeesToPaise } from "./db/catalogue.js";
import { isDatabaseUnavailableError, type DatabaseHealth } from "./db.js";
import { budgetCapPaise, DIET_VALUES } from "./domain/constants.js";
import { createTwiggyMcpServer } from "./mcp/server.js";

const BCRYPT_COST = 10;

// Never log SDK error bodies: they can contain credentials or request data.
function chatErrorCode(err: unknown): string {
  if (!(err instanceof Error)) return "UNKNOWN";
  const status = "status" in err ? err.status : "code" in err ? err.code : null;
  const http = typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600
    ? `HTTP_${status}` : "UNKNOWN";
  if (status === 404 && /no longer available to new users/i.test(err.message)) return "HTTP_404:MODEL_UNAVAILABLE";
  if (status === 400 && /thought.?signature/i.test(err.message)) return "HTTP_400:THOUGHT_SIGNATURE";
  if (status === 400 && /function.declarations|parameters_json_schema/i.test(err.message)) return "HTTP_400:TOOL_SCHEMA";
  const reason = [
    "API_KEY_INVALID", "API_KEY_SERVICE_BLOCKED", "RESOURCE_EXHAUSTED", "PERMISSION_DENIED",
    "UNAUTHENTICATED", "NOT_FOUND", "INVALID_ARGUMENT", "UNAVAILABLE", "INTERNAL",
    "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET",
  ].find(code => err.message.includes(code));
  return reason ? `${http}:${reason}` : http;
}

const searchQuerySchema = z.object({
  city: z.string().trim().min(1).optional(),
  cuisine: z.string().trim().min(1).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  maxPrice: z.coerce.number().positive().finite().optional(),
  budgetExclusive: z.enum(["true", "false"]).optional(),
  diet: z.enum(DIET_VALUES).optional(),
  excludeAllergens: z.string().optional(),
  minSpice: z.coerce.number().int().min(0).max(5).optional(),
  maxSpice: z.coerce.number().int().min(0).max(5).optional(),
  maxEta: z.coerce.number().int().positive().optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  includeClosed: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

const menuQuerySchema = z.object({
  diet: z.enum(DIET_VALUES).optional(),
  excludeAllergens: z.string().optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
});

function parseAllergenCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

const itemLimits = {
  excludeAllergens: z.array(z.string().trim().min(1)).optional(),
  requestDiet: z.enum(DIET_VALUES).optional(),
};
const addCartItemSchema = z.object({
  ...itemLimits,
  budgetExclusive: z.boolean().optional(),
  dishId: z.string().trim().min(1, "dishId is required"),
  quantity: z.number().int("quantity must be an integer").positive("quantity must be > 0").default(1),
  requestBudgetRupees: z.number().finite().positive().nullable().optional(),
});

const setCartQtySchema = z.object({
  ...itemLimits,
  quantity: z.number().int("quantity must be an integer").min(0, "quantity must be >= 0"),
});

const replaceCartItemSchema = z.object({
  ...itemLimits,
  fromDishId: z.string().trim().min(1, "fromDishId is required"),
  toDishId: z.string().trim().min(1, "toDishId is required"),
  quantity: z.number().int("quantity must be an integer").positive("quantity must be > 0").optional(),
});

const setCartBudgetSchema = z.object({
  requestBudgetRupees: z.number().finite().positive().nullable(),
  expectedRevision: z.number().int().positive().optional(),
  sessionId: z.string().trim().min(1).max(128).optional(),
});

function handleCartError(res: express.Response, err: unknown, fallback: string) {
  if (err instanceof CartError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  res.status(500).json({ error: fallback });
}

const previewOrderSchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const placeOrderSchema = z.object({
  confirmationId: z.string().trim().min(1, "confirmationId is required"),
  confirmHighValue: z.boolean().optional(),
});

function handleCheckoutError(res: express.Response, err: unknown, fallback: string) {
  if (err instanceof CheckoutError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  res.status(500).json({ error: fallback });
}

const chatRequestSchema = z.object({
  message: z.string().trim().min(1, "message is required").max(2000),
  sessionId: z.string().trim().min(1).max(128).optional(),
  searchTurnId: z.string().uuid().nullable().optional(),
});

export interface AppDependencies {
  webOrigin: string;
  checkDatabaseHealth: () => Promise<DatabaseHealth>;
  userStore: UserStore | null;
  commerceService?: CommerceService | null;
  cartService?: CartService | null;
  checkoutService?: CheckoutService | null;
  genieAgent?: Pick<GenieAgent, "handleMessage" | "onOrderLimitEdited"> | null;
  chatConfigured?: boolean;
}

export function createApp(deps: AppDependencies) {
  const app = express();
  const getUserStore = () => deps.userStore;
  const requireAuth = createRequireAuth(getUserStore);

  const allowedOrigins = new Set(
    deps.webOrigin
      .split(",")
      .map((item) => item.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/$/, "");
        if (allowedOrigins.has(normalized) || allowedOrigins.has("*")) {
          return callback(null, true);
        }
        return callback(new Error("Origin not allowed by CORS"));
      },
      allowedHeaders: ["Content-Type", "Authorization", "Accept", "Mcp-Session-Id", "MCP-Protocol-Version"],
      exposedHeaders: ["Mcp-Session-Id"],
    }),
  );
  app.use(express.json());

  app.get("/health", async (_req, res) => {
    const database = await deps.checkDatabaseHealth();
    const chatConfigured = Boolean(deps.chatConfigured ?? deps.genieAgent);
    res.json({
      status: "ok",
      service: "twiggy-genie-server",
      timestamp: new Date().toISOString(),
      database,
      chat: {
        status: chatConfigured ? "ready" : "unavailable",
        configured: chatConfigured,
      },
    });
  });

  app.post("/api/auth/signup", async (req, res) => {
    const store = getUserStore();
    if (!store) {
      res.status(503).json({ error: "Account creation is temporarily unavailable. Try again." });
      return;
    }

    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const { email, password, name, address, city, diet, allergens, budget } = parsed.data;

    try {
      const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
      const user = await store.createUserWithProfile({
        email,
        passwordHash,
        isEval: false,
        name: name ?? null,
        address: address ?? null,
        city,
        diet,
        allergens,
        defaultBudgetPaise: budget ?? null,
      });

      const { token, tokenHash } = generateBearerToken();
      await store.createAuthToken(user.id, tokenHash);

      res.status(201).json({ token, user });
    } catch (err) {
      if (err instanceof DuplicateEmailError) {
        res.status(409).json({ error: err.message });
        return;
      }
      if (isDatabaseUnavailableError(err)) {
        res.status(503).json({ error: "Account creation is temporarily unavailable. Try again." });
        return;
      }
      res.status(500).json({ error: "Unable to create account" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    const store = getUserStore();
    if (!store) {
      res.status(503).json({ error: "Sign-in is temporarily unavailable. Try again." });
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const { email, password } = parsed.data;

    try {
      const credentials = await store.findCredentialsByEmail(email);
      if (!credentials || !credentials.passwordHash || credentials.isEval) {
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const valid = await bcrypt.compare(password, credentials.passwordHash);
      if (!valid) {
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const user = await store.getUserProfile(credentials.id);
      if (!user) {
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const { token, tokenHash } = generateBearerToken();
      await store.createAuthToken(user.id, tokenHash);

      res.json({ token, user });
    } catch (err) {
      if (isDatabaseUnavailableError(err)) {
        res.status(503).json({ error: "Sign-in is temporarily unavailable. Try again." });
        return;
      }
      res.status(500).json({ error: "Unable to log in" });
    }
  });

  app.post("/api/auth/logout", requireAuth, async (req, res) => {
    const store = getUserStore()!;
    try {
      await store.revokeAuthToken(req.auth!.tokenId);
      res.status(204).end();
    } catch {
      res.status(500).json({ error: "Unable to log out" });
    }
  });

  app.get("/api/profile", requireAuth, (req, res) => {
    res.json({ user: req.auth!.user });
  });

  app.patch("/api/profile", requireAuth, async (req, res) => {
    const store = getUserStore()!;
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const { name, address, city, diet, allergens, budget } = parsed.data;

    try {
      // Ownership is strictly bound to req.auth.userId (ignores any userId in body/query).
      const updated = await store.updateProfile(req.auth!.userId, {
        ...(name !== undefined ? { name } : {}),
        ...(address !== undefined ? { address } : {}),
        ...(city !== undefined ? { city } : {}),
        ...(diet !== undefined ? { diet } : {}),
        ...(allergens !== undefined ? { allergens } : {}),
        ...(budget !== undefined ? { defaultBudgetPaise: budget } : {}),
      });

      if (!updated) {
        res.status(404).json({ error: "Profile not found" });
        return;
      }
      res.json({ user: updated });
    } catch {
      res.status(500).json({ error: "Unable to update profile" });
    }
  });

  /**
   * Organizer eval contract:
   * Every valid call creates a brand-new isolated user and returns {"token":"..."}.
   * No password, cookie, street address, or existing account is required.
   */
  app.post("/api/eval/token", async (req, res) => {
    const store = getUserStore();
    if (!store) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }

    const parsed = evalTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const { diet, allergens, city, budget } = parsed.data;

    try {
      const user = await store.createUserWithProfile({
        email: `eval-${randomUUID()}@eval.twiggy.local`,
        passwordHash: null,
        isEval: true,
        name: null,
        address: null,
        city,
        diet,
        allergens,
        defaultBudgetPaise: budget ?? null,
      });

      const { token, tokenHash } = generateBearerToken();
      await store.createAuthToken(user.id, tokenHash);

      res.status(201).json({ token });
    } catch {
      res.status(500).json({ error: "Unable to create eval user token" });
    }
  });

  app.get("/api/restaurants", async (req, res) => {
    const commerce = deps.commerceService ?? null;
    if (!commerce) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }

    const parsed = searchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    const q = parsed.data;
    if ((q.lat !== undefined) !== (q.lng !== undefined)) {
      res.status(400).json({ error: "Provide both lat and lng together" });
      return;
    }

    let maxPricePaise: number | undefined;
    if (q.maxPrice !== undefined) {
      try {
        maxPricePaise = budgetCapPaise(rupeesToPaise(q.maxPrice), q.budgetExclusive === "true");
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Invalid maxPrice" });
        return;
      }
    }

    try {
      const result = await commerce.searchRestaurants({
        city: q.city,
        cuisine: q.cuisine,
        minRating: q.minRating,
        maxPricePaise,
        diet: q.diet,
        excludeAllergens: parseAllergenCsv(q.excludeAllergens),
        minSpiceLevel: q.minSpice,
        maxSpiceLevel: q.maxSpice,
        maxEtaMinutes: q.maxEta,
        userLocation: q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined,
        includeClosed: q.includeClosed,
      });
      res.json(result);
    } catch {
      res.status(500).json({ error: "Restaurant search failed" });
    }
  });

  app.get("/api/restaurants/:restaurantId/menu", async (req, res) => {
    const commerce = deps.commerceService ?? null;
    if (!commerce) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }

    const parsed = menuQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    const q = parsed.data;
    if ((q.lat !== undefined) !== (q.lng !== undefined)) {
      res.status(400).json({ error: "Provide both lat and lng together" });
      return;
    }

    try {
      const menu = await commerce.getMenu(req.params.restaurantId, {
        diet: q.diet,
        excludeAllergens: parseAllergenCsv(q.excludeAllergens),
        userLocation: q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined,
      });
      if (!menu) {
        res.status(404).json({ error: "Restaurant not found" });
        return;
      }
      res.json(menu);
    } catch {
      res.status(500).json({ error: "Menu lookup failed" });
    }
  });

  app.get("/api/cart", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const cart = await cartService.viewCart(req.auth!.user);
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to load cart");
    }
  });

  app.post("/api/cart/items", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = addCartItemSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    let requestBudgetPaise: number | null | undefined;
    if (parsed.data.requestBudgetRupees !== undefined) {
      try {
        requestBudgetPaise =
          parsed.data.requestBudgetRupees === null
            ? null
            : rupeesToPaise(parsed.data.requestBudgetRupees);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Invalid budget" });
        return;
      }
    }

    try {
      const cart = await cartService.addItem(req.auth!.user, {
        ...parsed.data,
        requestBudgetPaise,
      });
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to add item to cart");
    }
  });

  app.patch("/api/cart/items/:dishId", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = setCartQtySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    try {
      const cart = await cartService.setQuantity(req.auth!.user, {
        dishId: String(req.params.dishId),
        ...parsed.data,
      });
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to update cart item quantity");
    }
  });

  app.delete("/api/cart/items/:dishId", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const cart = await cartService.removeItem(req.auth!.user, {
        dishId: String(req.params.dishId),
      });
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to remove item from cart");
    }
  });

  app.post("/api/cart/items/replace", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = replaceCartItemSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    try {
      const cart = await cartService.replaceItem(req.auth!.user, parsed.data);
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to replace cart item");
    }
  });

  app.patch("/api/cart/budget", requireAuth, async (req, res) => {
    const cartService = deps.cartService ?? null;
    if (!cartService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = setCartBudgetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    let requestBudgetPaise: number | null;
    try {
      requestBudgetPaise =
        parsed.data.requestBudgetRupees === null
          ? null
          : rupeesToPaise(parsed.data.requestBudgetRupees);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid budget" });
      return;
    }
    try {
      const cart = await cartService.setRequestBudget(req.auth!.user, requestBudgetPaise, {
        expectedRevision: parsed.data.expectedRevision,
      });
      if (parsed.data.sessionId) {
        await deps.genieAgent?.onOrderLimitEdited(req.auth!.user.id, parsed.data.sessionId, cart.requestBudgetRupees);
      }
      res.json({ cart });
    } catch (err) {
      handleCartError(res, err, "Unable to update request budget");
    }
  });

  app.post("/api/orders/preview", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = previewOrderSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }
    if ((parsed.data.lat !== undefined) !== (parsed.data.lng !== undefined)) {
      res.status(400).json({ error: "Provide both lat and lng together" });
      return;
    }
    try {
      const preview = await checkoutService.previewOrder(req.auth!.user, {
        userLocation:
          parsed.data.lat !== undefined && parsed.data.lng !== undefined
            ? { lat: parsed.data.lat, lng: parsed.data.lng }
            : undefined,
      });
      res.json({ preview });
    } catch (err) {
      handleCheckoutError(res, err, "Unable to preview order");
    }
  });

  app.post("/api/orders", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    const parsed = placeOrderSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: "A valid confirmationId from preview_order is required.",
        code: "MISSING_CONFIRMATION_ID",
        details: formatZodError(parsed.error).details,
      });
      return;
    }
    try {
      const result = await checkoutService.placeOrder(req.auth!.user, parsed.data);
      res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (err) {
      handleCheckoutError(res, err, "Unable to place order");
    }
  });

  app.get("/api/orders", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const orders = await checkoutService.listOrders(req.auth!.user);
      res.json({ orders });
    } catch {
      res.status(500).json({ error: "Unable to list orders" });
    }
  });

  app.get("/api/orders/:orderId/track", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const tracking = await checkoutService.trackOrder(req.auth!.user, String(req.params.orderId));
      res.json({ tracking });
    } catch (err) {
      handleCheckoutError(res, err, "Unable to track order");
    }
  });

  app.post("/api/orders/:orderId/cancel", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const result = await checkoutService.cancelOrder(req.auth!.user, String(req.params.orderId));
      res.json(result);
    } catch (err) {
      handleCheckoutError(res, err, "Unable to cancel order");
    }
  });

  app.get("/api/orders/:orderId", requireAuth, async (req, res) => {
    const checkoutService = deps.checkoutService ?? null;
    if (!checkoutService) {
      res.status(503).json({ error: "Database is not configured" });
      return;
    }
    try {
      const order = await checkoutService.getOrder(req.auth!.user, String(req.params.orderId));
      if (!order) {
        res.status(404).json({ error: "Order not found" });
        return;
      }
      res.json({ order });
    } catch {
      res.status(500).json({ error: "Unable to load order" });
    }
  });

  /**
   * Remote MCP Streamable HTTP endpoint (stateless, per-request auth).
   * Exposes exactly the 8 required Twiggy Genie tools bound to req.auth.user.
   */
  app.post("/mcp", requireAuth, async (req, res) => {
    const commerceService = deps.commerceService ?? null;
    const cartService = deps.cartService ?? null;
    const checkoutService = deps.checkoutService ?? null;

    if (!commerceService || !cartService || !checkoutService) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Database is not configured" },
        id: null,
      });
      return;
    }

    const mcpServer = createTwiggyMcpServer({
      user: req.auth!.user,
      commerceService,
      cartService,
      checkoutService,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      // Cast bypasses a property name overlap between Express req.auth (AuthContext)
      // and the MCP SDK's IncomingMessage.auth (AuthInfo); auth is already enforced by requireAuth.
      await transport.handleRequest(
        req as unknown as Parameters<typeof transport.handleRequest>[0],
        res,
        req.body,
      );
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", requireAuth, (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode. Use POST /mcp." },
      id: null,
    });
  });

  app.post("/api/chat", requireAuth, async (req, res) => {
    const genieAgent = deps.genieAgent ?? null;
    if (!genieAgent) {
      res.status(503).json({
        error: "GEMINI_API_KEY is not configured. Add it to repo-root .env to enable Genie chat.",
      });
      return;
    }

    const parsed = chatRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const bearerToken = extractBearerToken(req.header("authorization"));
    if (!bearerToken) {
      res.status(401).json({ error: "Missing bearer token" });
      return;
    }

    try {
      const result = await genieAgent.handleMessage({
        user: req.auth!.user,
        bearerToken,
        message: parsed.data.message,
        sessionId: parsed.data.sessionId,
        searchTurnId: parsed.data.searchTurnId,
      });
      res.json(result);
    } catch {
      // Never log bearer tokens or API keys.
      res.status(500).json({ error: "Genie failed to process that message" });
    }
  });

  app.post("/api/chat/stream", requireAuth, async (req, res) => {
    const genieAgent = deps.genieAgent ?? null;
    if (!genieAgent) {
      res.status(503).json({
        error: "GEMINI_API_KEY is not configured. Add it to repo-root .env to enable Genie chat.",
      });
      return;
    }

    const parsed = chatRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(formatZodError(parsed.error));
      return;
    }

    const bearerToken = extractBearerToken(req.header("authorization"));
    if (!bearerToken) {
      res.status(401).json({ error: "Missing bearer token" });
      return;
    }

    const requestId = randomUUID();
    let stage = "chat.start";
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      const result = await genieAgent.handleMessage({
        user: req.auth!.user,
        bearerToken,
        message: parsed.data.message,
        sessionId: parsed.data.sessionId,
        searchTurnId: parsed.data.searchTurnId,
        onToolEvent: (toolEvent) => writeEvent("tool", toolEvent),
        onStage: (next) => { stage = next; },
      });

      stage = "chat.stream";
      // Stream the reply in small word-aligned chunks so the UI renders smoothly.
      const chunks = result.reply.match(/\S+\s*/g) ?? [result.reply];
      for (const chunk of chunks) {
        writeEvent("delta", { text: chunk });
      }
      writeEvent("done", result);
      res.end();
    } catch (err) {
      console.error("chat.failure", JSON.stringify({ requestId, stage, code: chatErrorCode(err) }));
      writeEvent("error", { error: "Genie failed to process that message" });
      res.end();
    }
  });

  app.delete("/mcp", requireAuth, (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode." },
      id: null,
    });
  });

  return app;
}
