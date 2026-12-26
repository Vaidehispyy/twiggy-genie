-- Up Migration
CREATE TABLE genie_sessions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  state JSONB NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '30 minutes',
  PRIMARY KEY (user_id, session_id)
);
CREATE INDEX genie_sessions_expiry ON genie_sessions (expires_at);

-- Down Migration
DROP TABLE genie_sessions;
