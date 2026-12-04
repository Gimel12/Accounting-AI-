PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK(role IN ('accountant','client')), active INTEGER NOT NULL DEFAULT 1,
  password_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_id INTEGER NOT NULL, tenant_key TEXT NOT NULL, permissions TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_key)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, until INTEGER NOT NULL, count INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS access_migrations (name TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS client_ai_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT, model TEXT, effort TEXT, daily_limit INTEGER CHECK(daily_limit >= 0),
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS client_ai_requests (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  business_id INTEGER NOT NULL, tenant_key TEXT NOT NULL, day TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','completed')),
  lease_id TEXT NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(user_id, request_id)
);
CREATE INDEX IF NOT EXISTS client_ai_requests_usage ON client_ai_requests(user_id, day, state, expires);

-- An absent row retains the practice's existing Anthropic assistant configuration.
CREATE TABLE IF NOT EXISTS accountant_ai_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  effort TEXT
);
