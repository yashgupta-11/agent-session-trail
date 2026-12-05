-- Hand-made OpenCode 1.x database with a fork (schema-v1.sql is prepended at
-- test time). OpenCode 1.x `Session.fork` makes a new session with no link to
-- the original (only the title gains " (fork #1)") and copies each message
-- with `{ ...info, sessionID, id: <new>, parentID: <new parent> }`, and each
-- part under a new id: every other field, tokens and cost included, is kept.
--
-- ses_orig: u1 user, a1 assistant (tokens), u2 user, a2 assistant (tokens).
-- ses_fork (forked at u2, so it holds copies of u1 and a1): c1 and c2 are the
--   copies (new ids, c2's parentID points at c1), then its own f1 user and
--   f2 assistant.
-- ses_other: one assistant call with the same model and token counts as a1 but
--   a different creation time: a different call, which must still count.
-- Session ids are descending in OpenCode, so the fork sorts first.
INSERT INTO project VALUES ('prj_fork', '/work/fork', 'git', 1765000000000, 1765000000000);

INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES
 ('ses_2orig', 'prj_fork', 'tall-pine', '/work/fork', 'Add retries', '1.19.6', 1765000000000, 1765000100000),
 ('ses_1fork', 'prj_fork', 'short-oak', '/work/fork', 'Add retries (fork #1)', '1.19.6', 1765000200000, 1765000300000),
 ('ses_3other', 'prj_fork', 'wide-elm', '/work/fork', 'Unrelated', '1.19.6', 1765000400000, 1765000500000);

INSERT INTO message VALUES
 ('msg_orig0000000001UUUUUUUUUU', 'ses_2orig', 1765000000000, 1765000000000, '{"role":"user","time":{"created":1765000000000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_orig0000000002AAAAAAAAAA', 'ses_2orig', 1765000001000, 1765000004000, '{"role":"assistant","time":{"created":1765000001000,"completed":1765000004000},"parentID":"msg_orig0000000001UUUUUUUUUU","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/fork","root":"/work/fork"},"cost":0.004,"tokens":{"input":400,"output":40,"reasoning":0,"cache":{"read":2000,"write":100}},"finish":"stop"}'),
 ('msg_orig0000000003UUUUUUUUUU', 'ses_2orig', 1765000010000, 1765000010000, '{"role":"user","time":{"created":1765000010000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_orig0000000004AAAAAAAAAA', 'ses_2orig', 1765000011000, 1765000014000, '{"role":"assistant","time":{"created":1765000011000,"completed":1765000014000},"parentID":"msg_orig0000000003UUUUUUUUUU","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/fork","root":"/work/fork"},"cost":0.006,"tokens":{"input":600,"output":60,"reasoning":0,"cache":{"read":2400,"write":0}},"finish":"stop"}'),
 ('msg_fork0000000001CCCCCCCCCC', 'ses_1fork', 1765000200000, 1765000200000, '{"role":"user","time":{"created":1765000000000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_fork0000000002CCCCCCCCCC', 'ses_1fork', 1765000200001, 1765000200001, '{"role":"assistant","time":{"created":1765000001000,"completed":1765000004000},"parentID":"msg_fork0000000001CCCCCCCCCC","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/fork","root":"/work/fork"},"cost":0.004,"tokens":{"input":400,"output":40,"reasoning":0,"cache":{"read":2000,"write":100}},"finish":"stop"}'),
 ('msg_fork0000000003FFFFFFFFFF', 'ses_1fork', 1765000210000, 1765000210000, '{"role":"user","time":{"created":1765000210000},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-sonnet-4-5"}}'),
 ('msg_fork0000000004FFFFFFFFFF', 'ses_1fork', 1765000211000, 1765000214000, '{"role":"assistant","time":{"created":1765000211000,"completed":1765000214000},"parentID":"msg_fork0000000003FFFFFFFFFF","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/fork","root":"/work/fork"},"cost":0.005,"tokens":{"input":500,"output":50,"reasoning":0,"cache":{"read":2200,"write":0}},"finish":"stop"}'),
 ('msg_othr0000000001AAAAAAAAAA', 'ses_3other', 1765000401000, 1765000404000, '{"role":"assistant","time":{"created":1765000401000,"completed":1765000404000},"parentID":"msg_x","modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","agent":"build","path":{"cwd":"/work/fork","root":"/work/fork"},"cost":0.004,"tokens":{"input":400,"output":40,"reasoning":0,"cache":{"read":2000,"write":100}},"finish":"stop"}');

INSERT INTO part VALUES
 ('prt_orig_01', 'msg_orig0000000001UUUUUUUUUU', 'ses_2orig', 1765000000000, 1765000000000, '{"type":"text","text":"Add retries to the fetch helper."}'),
 ('prt_orig_02', 'msg_orig0000000002AAAAAAAAAA', 'ses_2orig', 1765000001000, 1765000004000, '{"type":"text","text":"Retries added."}'),
 ('prt_orig_03', 'msg_orig0000000003UUUUUUUUUU', 'ses_2orig', 1765000010000, 1765000010000, '{"type":"text","text":"Use exponential backoff."}'),
 ('prt_orig_04', 'msg_orig0000000004AAAAAAAAAA', 'ses_2orig', 1765000011000, 1765000014000, '{"type":"text","text":"Backoff added."}'),
 ('prt_fork_01', 'msg_fork0000000001CCCCCCCCCC', 'ses_1fork', 1765000200000, 1765000200000, '{"type":"text","text":"Add retries to the fetch helper."}'),
 ('prt_fork_02', 'msg_fork0000000002CCCCCCCCCC', 'ses_1fork', 1765000200001, 1765000200001, '{"type":"text","text":"Retries added."}'),
 ('prt_fork_03', 'msg_fork0000000003FFFFFFFFFF', 'ses_1fork', 1765000210000, 1765000210000, '{"type":"text","text":"Use a fixed delay instead."}'),
 ('prt_fork_04', 'msg_fork0000000004FFFFFFFFFF', 'ses_1fork', 1765000211000, 1765000214000, '{"type":"text","text":"Fixed delay added."}'),
 ('prt_othr_01', 'msg_othr0000000001AAAAAAAAAA', 'ses_3other', 1765000401000, 1765000404000, '{"type":"text","text":"Done."}');
