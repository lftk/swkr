CREATE TABLE accounts (
  account_id TEXT PRIMARY KEY,
  team_id TEXT,
  user_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE worker_state (
  worker_name TEXT PRIMARY KEY,
  paused_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE worker_kv (
  worker_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_name, key)
) STRICT;
CREATE INDEX idx_worker_kv_expires
  ON worker_kv(expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE worker_secrets (
  worker_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_name, key)
) STRICT;

CREATE TABLE worker_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_name TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT CHECK (data_json IS NULL OR json_valid(data_json)),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_worker_logs_time
  ON worker_logs(created_at DESC);
CREATE INDEX idx_worker_logs_worker_id
  ON worker_logs(worker_name, id DESC);

CREATE TABLE worker_timers (
  worker_name TEXT NOT NULL,
  key TEXT NOT NULL,
  fire_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  version TEXT NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0 CHECK (lease_until >= 0),
  lease_id TEXT,
  available_at INTEGER GENERATED ALWAYS AS (MAX(fire_at, lease_until)) VIRTUAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_name, key)
) STRICT;
CREATE INDEX idx_worker_timers_available
  ON worker_timers(available_at);
CREATE INDEX idx_worker_timers_worker_available
  ON worker_timers(worker_name, available_at);

CREATE TABLE worker_crons (
  worker_name TEXT NOT NULL,
  expression TEXT NOT NULL,
  minute INTEGER NOT NULL CHECK (minute >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_name, expression)
) STRICT;
