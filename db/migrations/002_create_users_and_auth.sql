-- Up Migration

CREATE TABLE users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (btrim(email) <> ''),
  password_hash TEXT,
  is_eval BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_users_password_required_for_regular CHECK (is_eval OR password_hash IS NOT NULL)
);

CREATE TABLE profiles (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  name TEXT,
  address TEXT,
  city TEXT NOT NULL CHECK (btrim(city) <> ''),
  diet TEXT NOT NULL CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  allergens TEXT[] NOT NULL DEFAULT '{}' CHECK (array_position(allergens, NULL) IS NULL),
  -- Money stored internally as integer paise (NULL means no default budget set).
  default_budget_paise INTEGER CHECK (default_budget_paise IS NULL OR default_budget_paise > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE auth_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- SHA-256 hex digest of the bearer token; raw tokens are never stored.
  token_hash TEXT NOT NULL UNIQUE CHECK (btrim(token_hash) <> ''),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_auth_tokens_user_id ON auth_tokens (user_id);

-- Down Migration

DROP TABLE IF EXISTS auth_tokens;
DROP TABLE IF EXISTS profiles;
DROP TABLE IF EXISTS users;
