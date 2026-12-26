-- Up Migration
ALTER TABLE carts
  ADD COLUMN exclude_allergens TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN request_diet TEXT CHECK (request_diet IN ('jain', 'veg', 'eggetarian', 'nonveg'));

-- Down Migration
ALTER TABLE carts DROP COLUMN exclude_allergens, DROP COLUMN request_diet;
