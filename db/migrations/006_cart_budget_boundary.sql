-- Up Migration
ALTER TABLE carts ADD COLUMN budget_exclusive BOOLEAN NOT NULL DEFAULT FALSE;

-- Down Migration
ALTER TABLE carts DROP COLUMN budget_exclusive;
