-- Hand-made OpenCode v1 database (schema-v1.sql is prepended at test time).
-- Session ses_v1main: a typed prompt with an image, a reasoning + tool turn
-- (one tool completed, one failed), a compaction (user message with a
-- compaction part, then a summary assistant message carrying its own tokens),
-- and an assistant turn that failed. Session ses_v1child is a subagent.
-- Session ses_both is also stored as legacy JSON (fixtures/opencode/data).
INSERT INTO project VALUES ('prj_demo', '/work/demo', 'git', 1764000000000, 1764000000000);

INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, cost, agent, model, time_created, time_updated) VALUES
 ('ses_v1main', 'prj_demo', NULL, 'brave-otter', '/work/demo', 'Add a health check', '1.4.2', 0.0441, 'build', '{"id":"claude-sonnet-4-5","providerID":"anthropic"}', 1764000000000, 1764000600000),
 ('ses_v1child', 'prj_demo', 'ses_v1main', 'quiet-heron', '/work/demo', 'Find the route file (@explore subagent)', '1.4.2', 0, 'explore', NULL, 1764000100000, 1764000150000),
 ('ses_both', 'prj_demo', NULL, 'calm-lynx', '/work/demo', 'Rename the config key', '1.1.4', 0, NULL, NULL, 1763000000000, 1763000100000);

-- ses_v1main
INSERT INTO message VALUES ('msg_0a1b2c3d4e5fAAAAAAAAAAAAAA', 'ses_v1main', 1764000000000, 1764000000000,
 '{"role":"user","time":{"created":1764000000000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}');
INSERT INTO part VALUES
 ('prt_0001', 'msg_0a1b2c3d4e5fAAAAAAAAAAAAAA', 'ses_v1main', 1764000000000, 1764000000000, '{"type":"text","text":"Add a health check endpoint."}'),
 ('prt_0002', 'msg_0a1b2c3d4e5fAAAAAAAAAAAAAA', 'ses_v1main', 1764000000000, 1764000000000, '{"type":"file","mime":"image/png","filename":"sketch.png","url":"data:image/png;base64,AAAA"}'),
 ('prt_0003', 'msg_0a1b2c3d4e5fAAAAAAAAAAAAAA', 'ses_v1main', 1764000000000, 1764000000000, '{"type":"text","text":"Called the Read tool with the following input: {\"filePath\":\"/work/demo/README.md\"}","synthetic":true}');

INSERT INTO message VALUES ('msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000001000, 1764000009000,
 '{"role":"assistant","time":{"created":1764000001000,"completed":1764000009000},"parentID":"msg_0a1b2c3d4e5fAAAAAAAAAAAAAA","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.0123,"tokens":{"input":1200,"output":300,"reasoning":50,"cache":{"read":8000,"write":400}},"finish":"tool-calls"}');
INSERT INTO part VALUES
 ('prt_0101', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000001000, 1764000001000, '{"type":"step-start","snapshot":"abc123"}'),
 ('prt_0102', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000001000, 1764000002000, '{"type":"reasoning","text":"Looking for the router.","time":{"start":1764000001500,"end":1764000002000}}'),
 ('prt_0103', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000002000, 1764000003000, '{"type":"text","text":"I will check the routes.","time":{"start":1764000002000,"end":1764000003000}}'),
 ('prt_0104', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000003000, 1764000004000, '{"type":"tool","callID":"toolu_01","tool":"bash","state":{"status":"completed","input":{"command":"ls src","description":"List source files"},"output":"app.ts\nroutes.ts\n","title":"List source files","metadata":{"exit":0},"time":{"start":1764000003000,"end":1764000004000}}}'),
 ('prt_0105', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000004000, 1764000005000, '{"type":"tool","callID":"toolu_02","tool":"read","state":{"status":"error","input":{"filePath":"/work/demo/src/missing.ts"},"error":"File not found","time":{"start":1764000004000,"end":1764000005000}}}'),
 ('prt_0106', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000005000, 1764000005000, '{"type":"tool","callID":"toolu_03","tool":"task","state":{"status":"completed","input":{"description":"Find the route file","prompt":"Find where routes are registered.","subagent_type":"explore"},"output":"src/routes.ts","title":"Find the route file","metadata":{"sessionId":"ses_v1child"},"time":{"start":1764000005000,"end":1764000008000}}}'),
 ('prt_0107', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000009000, 1764000009000, '{"type":"step-finish","reason":"tool-calls","snapshot":"def456","cost":0.0123,"tokens":{"input":1200,"output":300,"reasoning":50,"cache":{"read":8000,"write":400}}}'),
 ('prt_0108', 'msg_0a1b2c3d4e60BBBBBBBBBBBBBB', 'ses_v1main', 1764000009000, 1764000009000, '{"type":"patch","hash":"def456","files":["/work/demo/src/routes.ts"]}');

-- Compaction: the user message holds the compaction part, the assistant summary carries the tokens.
INSERT INTO message VALUES ('msg_0a1b2c3d4e61CCCCCCCCCCCCCC', 'ses_v1main', 1764000010000, 1764000010000,
 '{"role":"user","time":{"created":1764000010000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}');
INSERT INTO part VALUES ('prt_0201', 'msg_0a1b2c3d4e61CCCCCCCCCCCCCC', 'ses_v1main', 1764000010000, 1764000010000, '{"type":"compaction","auto":true}');
INSERT INTO message VALUES ('msg_0a1b2c3d4e62DDDDDDDDDDDDDD', 'ses_v1main', 1764000011000, 1764000015000,
 '{"role":"assistant","time":{"created":1764000011000,"completed":1764000015000},"parentID":"msg_0a1b2c3d4e61CCCCCCCCCCCCCC","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"compaction","agent":"compaction","path":{"cwd":"/work/demo","root":"/work/demo"},"summary":true,"cost":0.0218,"tokens":{"input":15000,"output":800,"reasoning":0,"cache":{"read":0,"write":0}},"finish":"stop"}');
INSERT INTO part VALUES ('prt_0301', 'msg_0a1b2c3d4e62DDDDDDDDDDDDDD', 'ses_v1main', 1764000011000, 1764000015000, '{"type":"text","text":"Summary: the health check goes in src/routes.ts."}');

-- A turn that failed before any tokens were recorded: an error, no usage.
INSERT INTO message VALUES ('msg_0a1b2c3d4e63EEEEEEEEEEEEEE', 'ses_v1main', 1764000020000, 1764000021000,
 '{"role":"user","time":{"created":1764000020000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}');
INSERT INTO part VALUES ('prt_0401', 'msg_0a1b2c3d4e63EEEEEEEEEEEEEE', 'ses_v1main', 1764000020000, 1764000020000, '{"type":"text","text":"Now add a test."}');
INSERT INTO message VALUES ('msg_0a1b2c3d4e64FFFFFFFFFFFFFF', 'ses_v1main', 1764000021000, 1764000022000,
 '{"role":"assistant","time":{"created":1764000021000},"error":{"name":"APIError","data":{"message":"Overloaded","statusCode":529,"isRetryable":true}},"parentID":"msg_0a1b2c3d4e63EEEEEEEEEEEEEE","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO part VALUES ('prt_0501', 'msg_0a1b2c3d4e64FFFFFFFFFFFFFF', 'ses_v1main', 1764000021500, 1764000021500, '{"type":"retry","attempt":1,"error":{"name":"APIError","data":{"message":"Overloaded","isRetryable":true}},"time":{"created":1764000021500}}');

INSERT INTO todo VALUES ('ses_v1main', 'Add the health check', 'completed', 'high', 0, 1764000003000, 1764000009000);

-- ses_v1child (subagent)
INSERT INTO message VALUES ('msg_0a1b2c3d4e70GGGGGGGGGGGGGG', 'ses_v1child', 1764000100000, 1764000100000,
 '{"role":"user","time":{"created":1764000100000},"agent":"explore","model":{"providerID":"anthropic","modelID":"claude-haiku-4-5"}}');
INSERT INTO part VALUES ('prt_0601', 'msg_0a1b2c3d4e70GGGGGGGGGGGGGG', 'ses_v1child', 1764000100000, 1764000100000, '{"type":"text","text":"Find where routes are registered."}');
INSERT INTO message VALUES ('msg_0a1b2c3d4e71HHHHHHHHHHHHHH', 'ses_v1child', 1764000101000, 1764000150000,
 '{"role":"assistant","time":{"created":1764000101000,"completed":1764000150000},"parentID":"msg_0a1b2c3d4e70GGGGGGGGGGGGGG","modelID":"claude-haiku-4-5","providerID":"anthropic","mode":"explore","agent":"explore","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.001,"tokens":{"input":500,"output":40,"reasoning":0,"cache":{"read":0,"write":0}},"finish":"stop"}');
INSERT INTO part VALUES ('prt_0701', 'msg_0a1b2c3d4e71HHHHHHHHHHHHHH', 'ses_v1child', 1764000101000, 1764000150000, '{"type":"text","text":"src/routes.ts"}');

-- ses_both: copied here by the 1.2 upgrade from the legacy JSON files, same ids.
INSERT INTO message VALUES ('msg_both_user_0000000000000001', 'ses_both', 1763000000000, 1763000000000,
 '{"role":"user","time":{"created":1763000000000},"agent":"build","model":{"providerID":"openai","modelID":"gpt-5"}}');
INSERT INTO part VALUES ('prt_both_01', 'msg_both_user_0000000000000001', 'ses_both', 1763000000000, 1763000000000, '{"type":"text","text":"Rename the config key."}');
INSERT INTO message VALUES ('msg_both_asst_0000000000000002', 'ses_both', 1763000001000, 1763000005000,
 '{"role":"assistant","time":{"created":1763000001000,"completed":1763000005000},"parentID":"msg_both_user_0000000000000001","modelID":"gpt-5","providerID":"openai","mode":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0,"tokens":{"input":900,"output":120,"reasoning":64,"cache":{"read":2048,"write":0}}}');
INSERT INTO part VALUES ('prt_both_02', 'msg_both_asst_0000000000000002', 'ses_both', 1763000001000, 1763000005000, '{"type":"text","text":"Renamed it."}');
