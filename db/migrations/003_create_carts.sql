-- Up Migration

CREATE TABLE carts (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- NULL when the cart is empty. Non-empty carts enforce a single restaurant.
  restaurant_id TEXT REFERENCES restaurants (id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  -- Explicit per-request limit (e.g. "under Rs 300") preserved across qty edits.
  -- Stored internally in integer paise. NULL means no explicit request limit.
  request_budget_paise INTEGER CHECK (request_budget_paise IS NULL OR request_budget_paise > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE cart_items (
  cart_user_id UUID NOT NULL REFERENCES carts (user_id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes (id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (cart_user_id, dish_id)
);

CREATE INDEX idx_cart_items_dish_id ON cart_items (dish_id);

-- Down Migration

DROP TABLE IF EXISTS cart_items;
DROP TABLE IF EXISTS carts;
