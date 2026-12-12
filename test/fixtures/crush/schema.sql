-- Hand-written schema of Crush's public SQLite store at
-- charmbracelet/crush 53032942c48d498a3cfd108183b2b47ed3d20092.
-- Columns come from internal/db/migrations and internal/db/models.go.
CREATE TABLE goose_db_version (
  version_id INTEGER PRIMARY KEY,
  is_applied INTEGER NOT NULL,
  tstamp TEXT
);
INSERT INTO goose_db_version (version_id, is_applied, tstamp) VALUES
  (20250424200609, 1, '2026-11-20 09:00:00'),
  (20261130000000, 1, '2026-11-20 09:00:00');

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT,
  title TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0.0,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  summary_message_id TEXT,
  todos TEXT,
  channel TEXT
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  parts TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  provider TEXT,
  is_summary_message INTEGER NOT NULL DEFAULT 0,
  prism_model_id TEXT,
  prism_model_name TEXT,
  prism_hypercredit_savings REAL,
  prism_dollar_savings REAL,
  model_name TEXT,
  prism_model_effort_id TEXT,
  prism_model_effort_name TEXT
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE read_files (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  read_at INTEGER NOT NULL
);

CREATE TABLE disabled_skills (name TEXT PRIMARY KEY);
CREATE TABLE enabled_skills (name TEXT PRIMARY KEY);
CREATE TABLE mcp_disabled_servers (name TEXT PRIMARY KEY);
CREATE TABLE mcp_enabled_servers (name TEXT PRIMARY KEY);
