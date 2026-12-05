-- Drift canary for the Cursor IDE reader: every line below holds one thing the
-- catalogue does not know. doctor must report each of them.
CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB, newColumn TEXT);
CREATE TABLE newTable (id INTEGER);
INSERT INTO cursorDiskKV (key, value) VALUES ('composerData:dddd0000-0000-4000-8000-00000000d001', '{"createdAt":1795168800000,"name":"Drift","newComposerField":true,"subagentInfo":{"parentRequestId":"r","newSubagentField":1}}');
INSERT INTO cursorDiskKV (key, value) VALUES ('bubbleId:dddd0000-0000-4000-8000-00000000d001:x1', '{"type":1,"bubbleId":"x1","text":"hello","createdAt":"2026-11-20T10:00:00.000Z","newBubbleField":1,"tokenCount":{"inputTokens":"12","outputTokens":0,"cachedTokens":5}}');
INSERT INTO cursorDiskKV (key, value) VALUES ('bubbleId:dddd0000-0000-4000-8000-00000000d001:x2', '{"type":2,"bubbleId":"x2","text":"hi","createdAt":"2026-11-20T10:00:01.000Z","toolFormerData":{"name":"edit_file","toolCallId":"t1","newToolField":true}}');
INSERT INTO cursorDiskKV (key, value) VALUES ('bubbleId:dddd0000-0000-4000-8000-00000000d001:x3', '{"type":3,"bubbleId":"x3","createdAt":"2026-11-20T10:00:02.000Z"}');
INSERT INTO cursorDiskKV (key, value) VALUES ('bubbleId:dddd0000-0000-4000-8000-00000000d001:x4', '{"type":2,');
INSERT INTO cursorDiskKV (key, value) VALUES ('checkpointId:dddd0000-0000-4000-8000-00000000d001:c1', '{}');
