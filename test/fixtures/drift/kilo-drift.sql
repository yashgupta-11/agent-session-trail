-- Drift canary for Kilo (kilo/schema.sql is prepended at test time): a new
-- column on a side table, a new message role, a new step-finish field and a
-- cache count whose type changed.
ALTER TABLE todo ADD COLUMN owner text;
INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_kdrift', 'prj_demo', 'odd-crab', '/work/demo', 'Drift canary', '7.99.0', 1769000000000, 1769000100000);
INSERT INTO message VALUES
 ('msg_kd000000001AAAAAAAAAAAAAA', 'ses_kdrift', 1769000000000, 1769000000000, '{"role":"tool","time":{"created":1769000000000}}'),
 ('msg_kd000000002BBBBBBBBBBBBBB', 'ses_kdrift', 1769000001000, 1769000002000, '{"role":"assistant","parentID":"msg_x","modelID":"m","providerID":"kilo","mode":"code","agent":"code","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":"7","write":0}}}');
INSERT INTO part VALUES
 ('prt_kd1', 'msg_kd000000002BBBBBBBBBBBBBB', 'ses_kdrift', 1769000002000, 1769000002000, '{"type":"step-finish","reason":"stop","cost":0,"latencyMs":40,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":7,"write":0}}}');
INSERT INTO todo VALUES ('ses_kdrift', 'Canary', 'pending', 'low', 0, 1769000000000, 1769000000000, 'someone');
