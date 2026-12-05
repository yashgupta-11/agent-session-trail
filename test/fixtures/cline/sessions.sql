-- Cline SDK index (sdk/packages/shared/src/db/sqlite-db.ts at fa6a3452).
-- @SESSIONS@ is replaced at test time with the fixture's sessions folder.
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  status TEXT NOT NULL,
  status_lock INTEGER NOT NULL DEFAULT 0,
  interactive INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  cwd TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  team_name TEXT,
  enable_tools INTEGER NOT NULL,
  enable_spawn INTEGER NOT NULL,
  enable_teams INTEGER NOT NULL,
  parent_session_id TEXT,
  parent_agent_id TEXT,
  agent_id TEXT,
  conversation_id TEXT,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  prompt TEXT,
  metadata_json TEXT,
  transcript_path TEXT NOT NULL DEFAULT '',
  hook_path TEXT NOT NULL,
  messages_path TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO sessions VALUES ('1784000000000_demo1', 'cli', 4242, '2026-07-01T10:00:00.000Z', '2026-07-01T10:05:00.000Z', 0, 'completed', 0, 1,
  'anthropic', 'claude-sonnet-4-5', '/work/demo', '/work/demo', NULL, 1, 1, 0, NULL, NULL, 'lead', NULL, 0, 'Add a health check endpoint',
  '{"title":"Add a health check endpoint"}', '', '', '@SESSIONS@/1784000000000_demo1/1784000000000_demo1.messages.json', '2026-07-01T10:05:00.000Z');
INSERT INTO sessions VALUES ('1784000000000_demo1__scout', 'cli', 4242, '2026-07-01T10:01:00.000Z', '2026-07-01T10:02:00.000Z', 0, 'completed', 0, 0,
  'anthropic', 'claude-haiku-4-5', '/work/demo', '/work/demo', NULL, 1, 0, 0, '1784000000000_demo1', 'lead', 'scout', NULL, 1, 'Find the test folder',
  NULL, '', '', '@SESSIONS@/1784000000000_demo1/scout.messages.json', '2026-07-01T10:02:00.000Z');
INSERT INTO sessions VALUES ('1784000000002_gone', 'cli', 9, '2026-07-03T08:00:00.000Z', NULL, NULL, 'running', 0, 1,
  'anthropic', 'claude-sonnet-4-5', '/work/gone', '/work/gone', NULL, 1, 0, 0, NULL, NULL, NULL, NULL, 0, NULL,
  NULL, '', '', '@SESSIONS@/1784000000002_gone/1784000000002_gone.messages.json', '2026-07-03T08:00:00.000Z');
