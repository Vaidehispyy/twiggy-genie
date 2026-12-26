-- Up Migration

CREATE TABLE restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  city TEXT NOT NULL CHECK (btrim(city) <> ''),
  cuisine TEXT NOT NULL CHECK (btrim(cuisine) <> ''),
  -- NULL preserves missing data; '' preserves an explicitly empty description.
  -- Content is untrusted application data and must never be executed as instructions.
  description TEXT,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  rating DOUBLE PRECISION NOT NULL CHECK (rating BETWEEN 0 AND 5),
  open_hours TEXT NOT NULL CHECK (open_hours ~ '^\d{2}:\d{2}-\d{2}:\d{2}$'),
  is_open BOOLEAN NOT NULL,
  price_band SMALLINT NOT NULL CHECK (price_band BETWEEN 1 AND 4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_restaurants_city_open ON restaurants (city, is_open);
CREATE INDEX idx_restaurants_cuisine ON restaurants (cuisine);
CREATE INDEX idx_restaurants_rating ON restaurants (rating DESC);

CREATE TABLE dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants (id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  veg_type TEXT NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly BOOLEAN NOT NULL,
  spice_level SMALLINT NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  -- NULL = missing/unknown allergen data (fail closed in guardrails).
  -- '{}' = explicitly empty allergen list (no allergens listed).
  allergens TEXT[] CHECK (allergens IS NULL OR array_position(allergens, NULL) IS NULL),
  -- Money stored internally as integer paise (1 INR = 100 paise).
  price_paise INTEGER NOT NULL CHECK (price_paise > 0),
  prep_minutes INTEGER NOT NULL CHECK (prep_minutes > 0),
  rating DOUBLE PRECISION NOT NULL CHECK (rating BETWEEN 0 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_dishes_jain_must_be_veg CHECK (NOT (jain_friendly AND veg_type <> 'veg'))
);

CREATE INDEX idx_dishes_restaurant_id ON dishes (restaurant_id);
CREATE INDEX idx_dishes_veg_jain ON dishes (veg_type, jain_friendly);
CREATE INDEX idx_dishes_price_paise ON dishes (price_paise);
CREATE INDEX idx_dishes_spice_level ON dishes (spice_level);
CREATE INDEX idx_dishes_allergens_gin ON dishes USING GIN (allergens);

-- Down Migration

DROP TABLE IF EXISTS dishes;
DROP TABLE IF EXISTS restaurants;
