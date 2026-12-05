-- Hand-made OpenCode database after the v2 upgrade (schema-v1.sql and
-- schema-v2.sql are prepended at test time). The v1 tables stay frozen with
-- full history; the v2 tables hold the lossy copy plus later turns.
--
-- ses_mig, v1: m1 user, m2 assistant (tokens), m3 user with a compaction part,
--   m4 summary assistant (tokens), m5 user with a synthetic part, m6 assistant
--   (tokens).
-- ses_mig, v2: copies of m1 and m2 (same ids), m3 turned into a compaction row
--   (same id, no tokens), m4 dropped, m5 copied plus a synthetic row whose id
--   the migration derived from m5's, m6 not carried (the migration stopped);
--   then post-upgrade turns n7 user, n8 assistant (tokens), n9 compaction with
--   its own tokens and cost.
-- ses_oldonly: a v1 session the migration never reached.
INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_mig', 'prj_demo', 'grey-moth', '/work/demo', 'Tidy the logger', '1.9.0', 1766000000000, 1766000500000),
 ('ses_oldonly', 'prj_demo', 'old-fox', '/work/old', 'Old session', '1.3.0', 1760000000000, 1760000100000);
INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_mig', 'prj_demo', 'grey-moth', '/work/demo', 'Tidy the logger', '1.9.0', 1766000000000, 1767000500000);

INSERT INTO message VALUES
 ('msg_mig00000001AAAAAAAAAAAAAA', 'ses_mig', 1766000000000, 1766000000000, '{"role":"user","time":{"created":1766000000000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_mig00000002BBBBBBBBBBBBBB', 'ses_mig', 1766000001000, 1766000002000, '{"role":"assistant","time":{"created":1766000001000,"completed":1766000002000},"parentID":"msg_mig00000001AAAAAAAAAAAAAA","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.001,"tokens":{"input":100,"output":10,"reasoning":0,"cache":{"read":0,"write":0}}}'),
 ('msg_mig00000003CCCCCCCCCCCCCC', 'ses_mig', 1766000003000, 1766000003000, '{"role":"user","time":{"created":1766000003000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_mig00000004DDDDDDDDDDDDDD', 'ses_mig', 1766000004000, 1766000006000, '{"role":"assistant","time":{"created":1766000004000,"completed":1766000006000},"parentID":"msg_mig00000003CCCCCCCCCCCCCC","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"compaction","agent":"compaction","path":{"cwd":"/work/demo","root":"/work/demo"},"summary":true,"cost":0.01,"tokens":{"input":5000,"output":300,"reasoning":0,"cache":{"read":0,"write":0}}}'),
 ('msg_mig00000005EEEEEEEEEEEEEE', 'ses_mig', 1766000007000, 1766000007000, '{"role":"user","time":{"created":1766000007000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_mig00000006FFFFFFFFFFFFFF', 'ses_mig', 1766000008000, 1766000009000, '{"role":"assistant","time":{"created":1766000008000,"completed":1766000009000},"parentID":"msg_mig00000005EEEEEEEEEEEEEE","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.002,"tokens":{"input":200,"output":20,"reasoning":0,"cache":{"read":0,"write":0}}}'),
 ('msg_old0000000100000000000000', 'ses_oldonly', 1760000000000, 1760000001000, '{"role":"assistant","time":{"created":1760000000000},"parentID":"msg_x","modelID":"gpt-4.1","providerID":"openai","mode":"build","path":{"cwd":"/work/old","root":"/work/old"},"cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO part VALUES
 ('prt_mig_01', 'msg_mig00000001AAAAAAAAAAAAAA', 'ses_mig', 1766000000000, 1766000000000, '{"type":"text","text":"Tidy the logger."}'),
 ('prt_mig_02', 'msg_mig00000002BBBBBBBBBBBBBB', 'ses_mig', 1766000001000, 1766000002000, '{"type":"text","text":"Done."}'),
 ('prt_mig_03', 'msg_mig00000003CCCCCCCCCCCCCC', 'ses_mig', 1766000003000, 1766000003000, '{"type":"compaction","auto":false}'),
 ('prt_mig_04', 'msg_mig00000004DDDDDDDDDDDDDD', 'ses_mig', 1766000004000, 1766000006000, '{"type":"text","text":"Summary: logger tidied."}'),
 ('prt_mig_05', 'msg_mig00000005EEEEEEEEEEEEEE', 'ses_mig', 1766000007000, 1766000007000, '{"type":"text","text":"Also add levels."}'),
 ('prt_mig_06', 'msg_mig00000005EEEEEEEEEEEEEE', 'ses_mig', 1766000007000, 1766000007000, '{"type":"text","text":"The user switched to plan mode.","synthetic":true}'),
 ('prt_mig_07', 'msg_mig00000006FFFFFFFFFFFFFF', 'ses_mig', 1766000008000, 1766000009000, '{"type":"text","text":"Levels added."}');

INSERT INTO session_message VALUES
 ('msg_mig00000001AAAAAAAAAAAAAA', 'ses_mig', 'user', 0, 1766000000000, 1766000000000, '{"text":"Tidy the logger.","time":{"created":1766000000000}}'),
 ('msg_mig00000002BBBBBBBBBBBBBB', 'ses_mig', 'assistant', 1, 1766000001000, 1766000002000, '{"agent":"build","model":{"providerID":"anthropic","id":"claude-sonnet-4-5","variant":"default"},"content":[{"type":"text","text":"Done."}],"cost":0.001,"tokens":{"input":100,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1766000001000,"completed":1766000002000}}'),
 ('msg_mig00000003CCCCCCCCCCCCCC', 'ses_mig', 'compaction', 2, 1766000003000, 1766000006000, '{"type":"compaction","status":"completed","reason":"manual","summary":"Summary: logger tidied.","time":{"created":1766000003000}}'),
 ('msg_mig00000005EEEEEEEEEEEEEE', 'ses_mig', 'user', 3, 1766000007000, 1766000007000, '{"text":"Also add levels.","time":{"created":1766000007000}}'),
 ('msg_mig00000005EZq3h7Kp2Lx9Wm', 'ses_mig', 'synthetic', 4, 1766000007000, 1766000007000, '{"text":"The user switched to plan mode.","time":{"created":1766000007000}}'),
 ('msg_new00000007GGGGGGGGGGGGGG', 'ses_mig', 'user', 5, 1767000000000, 1767000000000, '{"text":"Now write the docs.","time":{"created":1767000000000}}'),
 ('msg_new00000008HHHHHHHHHHHHHH', 'ses_mig', 'assistant', 6, 1767000001000, 1767000003000, '{"agent":"build","model":{"id":"claude-sonnet-4-5","providerID":"anthropic"},"content":[{"type":"text","text":"Docs written."}],"cost":0.002,"tokens":{"input":300,"output":40,"reasoning":10,"cache":{"read":1000,"write":0}},"time":{"created":1767000001000,"completed":1767000003000}}'),
 ('msg_new00000009IIIIIIIIIIIIII', 'ses_mig', 'compaction', 7, 1767000004000, 1767000006000, '{"status":"completed","reason":"auto","summary":"Summary: logger and docs done.","cost":0.003,"tokens":{"input":7000,"output":200,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1767000004000}}');
