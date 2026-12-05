-- Goose fixture data (schema 18): a user session with tool calls, thinking,
-- a compaction (summary message plus an is_compaction ledger row), a
-- carried-forward ledger row, a session tag and an injected turn-context
-- message; a subagent child session with its own ledger row; and a session
-- from before the ledger that only has accumulated totals, written in the
-- pre-1.10 content shapes. Built after schema-18.sql.
INSERT INTO schema_version (version, applied_at) VALUES (18, '2026-11-20 10:00:00');

INSERT INTO sessions (id, name, description, user_set_name, session_type, working_dir, created_at, updated_at, extension_data,
  total_tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  accumulated_total_tokens, accumulated_input_tokens, accumulated_output_tokens, accumulated_cache_read_tokens, accumulated_cache_write_tokens, accumulated_cost,
  provider_name, model_config_json, goose_mode, project_id)
VALUES ('20261120_1', 'Add a health check', '', 1, 'user', '/work/demo', '2026-11-20 10:00:00', '2026-11-20 10:01:00', '{}',
  15800, 15000, 800, 0, 0,
  41750, 40500, 1250, 20000, 2000, 0.084,
  'anthropic', '{"model_name":"claude-sonnet-4-5","context_limit":200000,"temperature":null}', 'auto', 'proj-demo');

INSERT INTO sessions (id, name, session_type, working_dir, created_at, updated_at, accumulated_total_tokens, accumulated_input_tokens, accumulated_output_tokens, accumulated_cache_read_tokens, accumulated_cache_write_tokens, accumulated_cost, provider_name, model_config_json, parent_session_id)
VALUES ('20261120_2', 'Find the route files', 'sub_agent', '/work/demo', '2026-11-20 10:00:06', '2026-11-20 10:00:09', 3200, 3000, 200, 1000, 0, 0.002, 'openai', '{"model_name":"gpt-5.5-mini"}', '20261120_1');

INSERT INTO sessions (id, name, description, session_type, working_dir, created_at, updated_at, total_tokens, input_tokens, output_tokens, accumulated_total_tokens, accumulated_input_tokens, accumulated_output_tokens, provider_name, model_config_json)
VALUES ('20250601_1', '', 'Fix the date test', 'user', '/work/demo', '2025-06-01T09:00:00+00:00', '2025-06-01T09:05:00+00:00', 1800, 1700, 100, 4500, 4000, 500, 'openai', '{"model_name":"gpt-4.1"}');

INSERT INTO session_tags (session_id, key, value) VALUES ('20261120_1', 'source', 'cli');

INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json) VALUES
('msg_a1', '20261120_1', 'user', '[{"type":"text","text":"Add a health check route."},{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}]', 1795000000, '{"userVisible":true,"agentVisible":true}'),
('msg_a2', '20261120_1', 'assistant', '[{"type":"thinking","thinking":"Check the tests first.","signature":"sig"},{"type":"text","text":"Running the tests."},{"type":"toolRequest","id":"toolu_01","toolCall":{"status":"success","value":{"name":"developer__shell","arguments":{"command":"npm test"}}}}]', 1795000005, '{"userVisible":true,"agentVisible":true,"inference":{"provider":"anthropic","requestedModel":"claude-sonnet-4-5","resolvedModel":"claude-sonnet-4-5-20250929"}}'),
('msg_a3', '20261120_1', 'user', '[{"type":"toolResponse","id":"toolu_01","toolResult":{"status":"success","value":{"content":[{"type":"text","text":"12 passing"}],"isError":false}}}]', 1795000006, '{"userVisible":true,"agentVisible":true}'),
('msg_a4', '20261120_1', 'assistant', '[{"type":"text","text":"Added GET /health."},{"type":"toolRequest","id":"toolu_02","toolCall":{"status":"error","error":"-32602: Invalid params","error_data":{"code":-32602,"message":"Invalid params"}}}]', 1795000010, '{"userVisible":true,"agentVisible":false,"usage":{"inputTokens":13000,"outputTokens":100,"cacheReadTokens":12000,"cost":0.006,"costSource":"estimated"}}'),
('msg_a5', '20261120_1', 'user', '[{"type":"toolResponse","id":"toolu_02","toolResult":{"status":"error","error":"-32602: Invalid params","error_data":{"code":-32602,"message":"Invalid params"}}}]', 1795000011, '{"userVisible":true,"agentVisible":false}'),
('msg_a6', '20261120_1', 'user', '[{"type":"text","text":"Summary: added a health route; tests pass."}]', 1795000020, '{"userVisible":false,"agentVisible":true,"compactionSummary":true}'),
('msg_a7', '20261120_1', 'assistant', '[{"type":"systemNotification","notificationType":"inlineMessage","msg":"Context compacted"},{"type":"actionRequired","data":{"actionType":"toolConfirmation","id":"toolu_03","toolName":"developer__shell","arguments":{"command":"rm build"},"prompt":null}},{"type":"error","kind":"creditsExhausted","message":"Out of credits"}]', 1795000030, '{"userVisible":true,"agentVisible":true}'),
('msg_a8', '20261120_1', 'user', '[{"type":"text","text":"<turn-context>cwd: /work/demo</turn-context>"}]', 1795000040, '{"userVisible":false,"agentVisible":true,"turnContext":true}'),
('msg_b1', '20261120_2', 'user', '[{"type":"text","text":"Find the route files."}]', 1795000006, '{"userVisible":true,"agentVisible":true}'),
('msg_b2', '20261120_2', 'assistant', '[{"type":"text","text":"src/routes.ts"}]', 1795000008, '{"userVisible":true,"agentVisible":true,"inference":{"provider":"openai","requestedModel":"gpt-5.5-mini"}}'),
('msg_20250601_1_1', '20250601_1', 'user', '[{"type":"text","text":"Fix the failing date test."}]', 1748768400, NULL),
('msg_20250601_1_2', '20250601_1', 'assistant', '[{"type":"reasoning","text":"The helper uses getDay."},{"type":"frontendToolRequest","id":"call_1","toolCall":{"status":"success","value":{"name":"edit_file","arguments":{"path":"src/date.ts"}}}}]', 1748768410, '{"userVisible":true,"agentVisible":true}'),
('msg_20250601_1_3', '20250601_1', 'user', '[{"type":"toolResponse","id":"call_1","toolResult":{"status":"success","value":[{"type":"text","text":"edited"}]}}]', 1748768420, '{"userVisible":true,"agentVisible":true}'),
('msg_20250601_1_4', '20250601_1', 'assistant', '[{"type":"conversationCompacted","msg":"Conversation compacted"},{"type":"contextLengthExceeded","msg":"Context too long"},{"type":"summarizationRequested","msg":"Summarize?"}]', 1748768430000, '{"userVisible":true,"agentVisible":true}');

INSERT INTO usage_ledger (id, session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source, is_compaction) VALUES
(1, '20261120_1', 1795000001, NULL, 500, 50, 550, 0, 0, NULL, 'carried_forward', 0),
(2, '20261120_1', 1795000005, 'claude-sonnet-4-5-20250929', 12000, 300, 12300, 8000, 2000, 0.021, 'provider_reported', 0),
(3, '20261120_1', 1795000010, 'claude-sonnet-4-5-20250929', 13000, 100, 13100, 12000, 0, 0.006, 'estimated', 0),
(4, '20261120_1', 1795000020, 'claude-sonnet-4-5-20250929', 15000, 800, 15800, 0, 0, 0.057, 'estimated', 1),
(5, '20261120_2', 1795000008, 'gpt-5.5-mini', 3000, 200, 3200, 1000, 0, 0.002, 'provider_reported', 0);
