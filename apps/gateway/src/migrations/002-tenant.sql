CREATE TABLE tenant_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  container_id TEXT,
  state TEXT NOT NULL,
  last_active_at TEXT,
  updated_at TEXT NOT NULL
);
