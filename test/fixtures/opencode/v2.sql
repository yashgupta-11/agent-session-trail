-- Hand-made OpenCode v2 database (schema-v2.sql is prepended at test time).
-- Session ses_v2main: a prompt, an assistant step with inline content, an
-- assistant step whose content is split into session_part rows (a text, a
-- completed tool with a file result, a running tool), a user shell command,
-- a model switch, a compaction that recorded its own tokens and cost, an
-- injected system update, and the idle marker that ends the turn.
INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, cost, agent, model, time_created, time_updated) VALUES
 ('ses_v2main', 'prj_demo', NULL, 'swift-crane', '/work/demo', 'Fix the date test', '2.4.4', 0.05, 'build', '{"id":"gpt-5.5","providerID":"openai"}', 1765000000000, 1765000900000),
 ('ses_v2child', 'prj_demo', 'ses_v2main', 'small-wren', '/work/demo', 'Search tests', '2.4.4', 0, 'explore', NULL, 1765000300000, 1765000400000);

INSERT INTO session_message VALUES
 ('msg_v2_0001', 'ses_v2main', 'user', 1, 1765000000000, 1765000000000,
  '{"text":"Fix the failing date test.","files":[{"mime":"text/plain","source":{"type":"uri","uri":"file:///work/demo/notes.txt"},"name":"notes.txt","uri":"media:0000000000000000000000000000000000000000000000000000000000000001"}],"time":{"created":1765000000000}}'),
 ('msg_v2_0002', 'ses_v2main', 'assistant', 2, 1765000001000, 1765000004000,
  '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai","variant":"default"},"content":[{"type":"reasoning","text":"Check the date helper first.","time":{"created":1765000001000,"completed":1765000001500}},{"type":"text","text":"Reading the helper."},{"type":"tool","id":"call_A1","name":"read","state":{"status":"completed","input":{"filePath":"/work/demo/src/date.ts"},"content":[{"type":"text","text":"export const day = (d) => d.getDay()"}]},"time":{"created":1765000002000,"completed":1765000003000}}],"finish":"tool-calls","cost":0.02,"tokens":{"input":3000,"output":200,"reasoning":100,"cache":{"read":10000,"write":0}},"time":{"created":1765000001000,"completed":1765000004000}}'),
 ('msg_v2_0003', 'ses_v2main', 'assistant', 3, 1765000005000, 1765000009000,
  '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"finish":"tool-calls","cost":0.01,"tokens":{"input":500,"output":150,"reasoning":0,"cache":{"read":13000,"write":0}},"time":{"created":1765000005000,"completed":1765000009000}}'),
 ('msg_v2_0004', 'ses_v2main', 'shell', 4, 1765000010000, 1765000011000,
  '{"shellID":"sh_1","command":"npm test","status":"exited","exit":1,"output":{"output":"1 failing","cursor":9,"size":9,"truncated":false},"time":{"created":1765000010000,"completed":1765000011000}}'),
 ('msg_v2_0005', 'ses_v2main', 'model-switched', 5, 1765000012000, 1765000012000,
  '{"model":{"id":"gpt-5.5-mini","providerID":"openai"},"previous":{"id":"gpt-5.5","providerID":"openai"},"time":{"created":1765000012000}}'),
 ('msg_v2_0006', 'ses_v2main', 'compaction', 6, 1765000013000, 1765000016000,
  '{"status":"completed","reason":"auto","model":{"id":"gpt-5.5-mini","providerID":"openai"},"summary":"Summary: the test used getDay instead of getDate.","cost":0.004,"tokens":{"input":20000,"output":600,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1765000013000}}'),
 ('msg_v2_0007', 'ses_v2main', 'system', 7, 1765000017000, 1765000017000,
  '{"text":"The working directory changed.","description":"cwd update","time":{"created":1765000017000}}'),
 ('msg_v2_0008', 'ses_v2main', 'agent-switched', 8, 1765000018000, 1765000018000,
  '{"agent":"plan","previous":"build","time":{"created":1765000018000}}'),
 ('msg_v2_0009', 'ses_v2main', 'idle', 9, 1765000019000, 1765000019000,
  '{"outcome":"succeeded","time":{"created":1765000019000}}');

INSERT INTO session_part VALUES
 ('msg_v2_0003', 'ses_v2main', 0, 'text', NULL, 1765000005000, 1765000005000, '{"type":"text","text":"Fixing the helper."}'),
 ('msg_v2_0003', 'ses_v2main', 1, 'tool', 'call_B1', 1765000006000, 1765000008000,
  '{"type":"tool","id":"call_B1","name":"screenshot","state":{"status":"completed","input":{"url":"http://localhost:3000"},"content":[{"type":"text","text":"Saved"},{"type":"file","uri":"media:0000000000000000000000000000000000000000000000000000000000000002","mime":"image/png","name":"shot.png"}],"metadata":{"bytes":2048}},"time":{"created":1765000006000,"completed":1765000008000}}'),
 ('msg_v2_0003', 'ses_v2main', 2, 'tool', 'call_B2', 1765000008500, 1765000008500,
  '{"type":"tool","id":"call_B2","name":"bash","state":{"status":"running","input":{"command":"npm test"},"metadata":{}},"time":{"created":1765000008500}}');

INSERT INTO session_inbox VALUES ('msg_v2_0100', 'ses_v2main', 'user', '{"text":"and update the changelog"}', 'queued', 0, 10, 1765000018500);

-- ses_v2child (subagent)
INSERT INTO session_message VALUES
 ('msg_v2_0201', 'ses_v2child', 'user', 1, 1765000300000, 1765000300000, '{"text":"Search the tests for getDay.","time":{"created":1765000300000}}'),
 ('msg_v2_0202', 'ses_v2child', 'assistant', 2, 1765000301000, 1765000302000,
  '{"agent":"explore","model":{"id":"gpt-5.5-mini","providerID":"openai"},"content":[{"type":"text","text":"Found one use."}],"cost":0,"tokens":{"input":800,"output":30,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1765000301000,"completed":1765000302000}}');
