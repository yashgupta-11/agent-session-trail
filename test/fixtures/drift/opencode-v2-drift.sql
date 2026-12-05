-- Drift canary for OpenCode v2 SQLite (schema-v2.sql is prepended at test time):
-- a new column, a new message type, a new field, a new content type and a
-- token count whose type changed.
ALTER TABLE session_message ADD COLUMN lane text;
INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_drift2', 'prj_demo', 'odd-toad', '/work/demo', 'Drift canary', '2.99.0', 1769000000000, 1769000100000);
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data, lane) VALUES
 ('msg_d2_0001', 'ses_drift2', 'handoff', 1, 1769000000000, 1769000000000, '{"to":"reviewer","time":{"created":1769000000000}}', 'a'),
 ('msg_d2_0002', 'ses_drift2', 'assistant', 2, 1769000001000, 1769000002000, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"priority":"high","content":[],"cost":0.01,"tokens":{"input":100,"output":"150","reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1769000001000}}', 'a');
INSERT INTO session_part VALUES
 ('msg_d2_0002', 'ses_drift2', 0, 'image', NULL, 1769000001000, 1769000001000, '{"type":"image","uri":"media:00"}');
