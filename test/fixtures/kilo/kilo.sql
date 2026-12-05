-- Hand-made Kilo database (schema.sql is prepended at test time).
-- ses_kilo1: a prompt with Kilo's editor context, an assistant turn with no
-- `time` object (kept, dated by the row), a step-finish with Kilo's extra
-- fields, a todo, a queued input, a context epoch, and one turn the newer
-- runner wrote only to session_message. ses_migrated_x: a task imported from
-- the old VS Code extension, zero tokens (no usage).
INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_kilo1', 'prj_demo', 'lucky-seal', '/work/demo', 'Add a health check', '7.8.43', 1768000000000, 1768000900000),
 ('ses_migrated_x', 'prj_demo', 'old-task', '/work/demo', 'Imported task', '7.8.43', 1750000000000, 1750000000000);

INSERT INTO message VALUES
 ('msg_k0000000001AAAAAAAAAAAAAA', 'ses_kilo1', 1768000000000, 1768000000000, '{"role":"user","time":{"created":1768000000000},"agent":"code","model":{"providerID":"kilo","modelID":"anthropic/claude-sonnet-4.5"},"editorContext":{"directory":"/work/demo","activeFile":"src/app.ts","openTabs":["src/app.ts"]}}'),
 ('msg_k0000000002BBBBBBBBBBBBBB', 'ses_kilo1', 1768000001000, 1768000004000, '{"role":"assistant","parentID":"msg_k0000000001AAAAAAAAAAAAAA","modelID":"anthropic/claude-sonnet-4.5","providerID":"kilo","mode":"code","agent":"code","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.015,"tokens":{"total":4210,"input":1000,"output":200,"reasoning":10,"cache":{"read":3000,"write":0}},"finish":"stop"}'),
 ('msg_mig_legacy_000000000001', 'ses_migrated_x', 1750000000000, 1750000000000, '{"role":"assistant","time":{"created":1750000000000},"parentID":"msg_x","modelID":"legacy","providerID":"legacy","mode":"code","agent":"code","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO part VALUES
 ('prt_k_01', 'msg_k0000000001AAAAAAAAAAAAAA', 'ses_kilo1', 1768000000000, 1768000000000, '{"type":"text","text":"Add a health check."}'),
 ('prt_k_02', 'msg_k0000000002BBBBBBBBBBBBBB', 'ses_kilo1', 1768000001000, 1768000002000, '{"type":"text","text":"Added /health."}'),
 ('prt_k_03', 'msg_k0000000002BBBBBBBBBBBBBB', 'ses_kilo1', 1768000004000, 1768000004000, '{"type":"step-finish","reason":"stop","model":{"providerID":"kilo","modelID":"anthropic/claude-sonnet-4.5"},"generationID":"gen-1","metrics":{"prompt":120,"generation":40,"source":"provider"},"time":{"start":1768000001000,"end":1768000004000,"elapsed":2500},"cost":0.015,"tokens":{"total":4210,"input":1000,"output":200,"reasoning":10,"cache":{"read":3000,"write":0}}}');

INSERT INTO session_message VALUES
 ('msg_k0000000010CCCCCCCCCCCCCC', 'ses_kilo1', 'user', 1, 1768000100000, 1768000100000, '{"text":"Now add a test.","time":{"created":1768000100000}}'),
 ('msg_k0000000011DDDDDDDDDDDDDD', 'ses_kilo1', 'assistant', 2, 1768000101000, 1768000105000,
  '{"agent":"code","model":{"id":"anthropic/claude-sonnet-4.5","providerID":"kilo"},"content":[{"type":"text","id":"txt_1","text":"Test added."},{"type":"tool","id":"call_K1","name":"write","provider":{"executed":false},"state":{"status":"completed","input":{"filePath":"/work/demo/test/health.test.ts"},"content":[{"type":"text","text":"Wrote file"}],"structured":{}},"time":{"created":1768000102000,"completed":1768000103000}}],"cost":0.006,"tokens":{"input":400,"output":90,"reasoning":0,"cache":{"read":4000,"write":0}},"time":{"created":1768000101000,"completed":1768000105000}}'),
 ('msg_k0000000012EEEEEEEEEEEEEE', 'ses_kilo1', 'compaction', 3, 1768000200000, 1768000200000,
  '{"reason":"auto","summary":"Summary: health check and test.\n\nRecent context:\nAdded a test.","kilo_summary":"Summary: health check and test.","recent":"Added a test.","time":{"created":1768000200000}}');

INSERT INTO todo VALUES ('ses_kilo1', 'Write the test', 'in_progress', 'medium', 0, 1768000100000, 1768000100000);
INSERT INTO session_input VALUES ('msg_k0000000013FFFFFFFFFFFFFF', 'ses_kilo1', '{"text":"and the docs"}', 'queued', 4, NULL, 1768000300000);
INSERT INTO session_context_epoch VALUES ('ses_kilo1', 'baseline-1', '{"files":[]}', 0);
