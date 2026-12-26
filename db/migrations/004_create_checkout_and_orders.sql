-- Up Migration

CREATE TABLE order_confirmations (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants (id) ON DELETE RESTRICT,
  cart_revision INTEGER NOT NULL CHECK (cart_revision >= 1),
  items_snapshot JSONB NOT NULL,
  subtotal_paise INTEGER NOT NULL CHECK (subtotal_paise > 0),
  total_paise INTEGER NOT NULL CHECK (total_paise > 0),
  eta_minutes INTEGER NOT NULL CHECK (eta_minutes > 0),
  distance_km DOUBLE PRECISION NOT NULL CHECK (distance_km >= 0),
  travel_minutes INTEGER NOT NULL CHECK (travel_minutes >= 0),
  delivery_address TEXT,
  requires_high_value_approval BOOLEAN NOT NULL,
  -- 0 = awaiting first place_order call; 1 = first warning acknowledged, awaiting second explicit approval.
  high_value_approval_step SMALLINT NOT NULL DEFAULT 0 CHECK (high_value_approval_step IN (0, 1)),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  order_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_order_confirmations_user_id ON order_confirmations (user_id);

CREATE TABLE orders (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants (id) ON DELETE RESTRICT,
  restaurant_name TEXT NOT NULL,
  -- UNIQUE guarantees at most one order per confirmation ID even under concurrency.
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES order_confirmations (id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  delivery_address TEXT,
  city TEXT NOT NULL,
  subtotal_paise INTEGER NOT NULL CHECK (subtotal_paise > 0),
  total_paise INTEGER NOT NULL CHECK (total_paise > 0),
  eta_minutes INTEGER NOT NULL CHECK (eta_minutes > 0),
  distance_km DOUBLE PRECISION NOT NULL CHECK (distance_km >= 0),
  travel_minutes INTEGER NOT NULL CHECK (travel_minutes >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_orders_user_id_created ON orders (user_id, created_at DESC);

CREATE TABLE order_items (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes (id) ON DELETE RESTRICT,
  dish_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_paise INTEGER NOT NULL CHECK (unit_price_paise > 0),
  line_total_paise INTEGER NOT NULL CHECK (line_total_paise > 0)
);

CREATE INDEX idx_order_items_order_id ON order_items (order_id);

ALTER TABLE order_confirmations
  ADD CONSTRAINT fk_order_confirmations_order_id
  FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT;

-- Down Migration

ALTER TABLE order_confirmations DROP CONSTRAINT IF EXISTS fk_order_confirmations_order_id;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS order_confirmations;
