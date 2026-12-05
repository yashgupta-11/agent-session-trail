-- Drift canary for OpenCode v1 SQLite (schema-v1.sql is prepended at test time):
-- a new column, a new session-related table, a new message field, a new part
-- type and a token count whose type changed.
ALTER TABLE message ADD COLUMN weight integer;
CREATE TABLE session_event (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL);
INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_drift1', 'prj_demo', 'odd-newt', '/work/demo', 'Drift canary', '1.99.0', 1769000000000, 1769000100000);
INSERT INTO message (id, session_id, time_created, time_updated, data, weight) VALUES
 ('msg_d0000000001AAAAAAAAAAAAAA', 'ses_drift1', 1769000000000, 1769000000000, '{"role":"user","time":{"created":1769000000000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"},"mood":"curious"}', 1),
 ('msg_d0000000002BBBBBBBBBBBBBB', 'ses_drift1', 1769000001000, 1769000002000, '{"role":"assistant","time":{"created":1769000001000},"parentID":"msg_d0000000001AAAAAAAAAAAAAA","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.01,"tokens":{"input":"1200","output":30,"reasoning":0,"cache":{"read":0,"write":0}}}', 1);
INSERT INTO part VALUES
 ('prt_d1', 'msg_d0000000001AAAAAAAAAAAAAA', 'ses_drift1', 1769000000000, 1769000000000, '{"type":"text","text":"Canary prompt."}'),
 ('prt_d2', 'msg_d0000000002BBBBBBBBBBBBBB', 'ses_drift1', 1769000001000, 1769000001000, '{"type":"canvas","shapes":[]}');
