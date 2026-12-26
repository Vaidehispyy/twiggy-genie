-- Up Migration

ALTER TABLE orders
  ADD COLUMN cancelled_at TIMESTAMPTZ,
  ADD COLUMN delivered_at TIMESTAMPTZ;

-- Persisted transition log for restart-safe order tracking and auditability.
CREATE TABLE order_events (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  occurred_at TIMESTAMPTZ NOT NULL,
  note TEXT,
  UNIQUE (order_id, status)
);

CREATE INDEX idx_order_events_order_id ON order_events (order_id, occurred_at ASC);

-- Down Migration

DROP TABLE IF EXISTS order_events;
ALTER TABLE orders
  DROP COLUMN IF EXISTS delivered_at,
  DROP COLUMN IF EXISTS cancelled_at;
