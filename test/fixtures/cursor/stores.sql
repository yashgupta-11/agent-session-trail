-- Synthetic Cursor Agent store.db (chats/<hash>/<id>/store.db), shapes from
-- codeburn tests/providers/cursor-agent.test.ts `writeStoreDb`. The test
-- puts the meta JSON in place of the marker in the meta row; it is stored
-- hex-encoded, and its blobEncryptionKey is a made-up value that must never
-- appear in events.
CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO meta VALUES ('0', lower(hex(CAST('@META@' AS BLOB))));
INSERT INTO blobs VALUES ('m1', CAST('{"role":"system","content":"You are a coding agent."}' AS BLOB));
INSERT INTO blobs VALUES ('m2', CAST('{"role":"user","content":"<user_info>\nOS Version: darwin\n</user_info>"}' AS BLOB));
INSERT INTO blobs VALUES ('m3', CAST('{"role":"user","content":[{"type":"text","text":"<timestamp>Friday, Nov 20, 2026, 2:05 AM (UTC-8)</timestamp>\n<user_query>\nbump the version\n</user_query>"}]}' AS BLOB));
INSERT INTO blobs VALUES ('m4', CAST('{"id":"1","role":"assistant","content":[{"type":"reasoning","text":"Check package.json.","signature":"s","providerOptions":{"cursor":{"modelName":"gpt-5.2"}}},{"type":"tool-call","toolCallId":"call_1","toolName":"Shell","args":{"command":"npm version patch"}}]}' AS BLOB));
INSERT INTO blobs VALUES ('m5', CAST('{"role":"tool","content":[{"type":"tool-result","toolCallId":"call_1","toolName":"Shell","result":"v1.0.1"}]}' AS BLOB));
INSERT INTO blobs VALUES ('m6', CAST('{"id":"2","role":"assistant","content":[{"type":"text","text":"Bumped to 1.0.1."}]}' AS BLOB));
-- A protobuf conversation root (field 1: a 2-byte id, field 26: a time). Not decoded.
INSERT INTO blobs VALUES ('root1', X'0a02abcdd00180c0a1b1f533');
