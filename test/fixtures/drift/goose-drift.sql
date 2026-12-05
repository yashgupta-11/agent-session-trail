-- Goose drift canary, built after the schema-18 DDL: a newer schema
-- version, a new table, a new column, an unknown content block, an unknown
-- metadata field, an unknown role, invalid JSON, and a ledger count stored
-- as text.
INSERT INTO schema_version (version) VALUES (18);
INSERT INTO schema_version (version) VALUES (19);
CREATE TABLE telemetry (id INTEGER PRIMARY KEY);
ALTER TABLE messages ADD COLUMN sentiment TEXT;
INSERT INTO sessions (id, name, working_dir, created_at, updated_at, model_config_json) VALUES ('drift_1', 'Drift canary', '/work/demo', '2026-11-20 10:00:00', '2026-11-20 10:00:00', '{"model_name":"claude-sonnet-4-5"}');
INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json) VALUES
('d1', 'drift_1', 'user', '[{"type":"text","text":"Add a health check."},{"type":"hologram","data":"x"}]', 1795000000, '{"userVisible":true,"agentVisible":true,"mood":"curious"}'),
('d2', 'drift_1', 'narrator', '[{"type":"text","text":"?"}]', 1795000001, NULL),
('d3', 'drift_1', 'assistant', '[{"type":"text"', 1795000002, NULL);
INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, cost, cost_source) VALUES ('drift_1', 1795000003, 'claude-sonnet-4-5', 'twelve', 3, 0.001, 'telepathic');
