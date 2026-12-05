-- Synthetic Cursor global state.vscdb (User/globalStorage). Hand-made from the
-- shapes in codeburn src/providers/cursor.ts and its tests; no real data.
CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);

-- A: a current-build agent chat in workspace /work/demo. Every tokenCount is {0,0}.
-- Bubbles are inserted out of order; the composer's header list gives the order.
INSERT INTO cursorDiskKV VALUES ('bubbleId:aaaaaaaa-0000-4000-8000-000000000001:a3', '{"_v":3,"type":2,"bubbleId":"a3","text":"Two tests still fail.","toolFormerData":{"tool":1,"toolCallId":"toolu_2","name":"run_terminal_cmd","status":"error","rawArgs":"{\"command\":\"npm test\"}","result":"{\"output\":\"2 failing\"}"},"modelInfo":{"modelName":"claude-4.6-sonnet"},"createdAt":"2026-11-20T10:01:10.000Z","requestId":"req-2","tokenCount":{"inputTokens":0,"outputTokens":0},"codeBlocks":[]}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:aaaaaaaa-0000-4000-8000-000000000001:u1', '{"_v":3,"type":1,"bubbleId":"u1","text":"Fix the failing parser test","richText":"{\"root\":{}}","createdAt":"2026-11-20T10:00:00.000Z","requestId":"req-1","conversationId":"","tokenCount":{"inputTokens":0,"outputTokens":0}}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:aaaaaaaa-0000-4000-8000-000000000001:a2', '{"_v":3,"type":2,"bubbleId":"a2","text":"The parser dropped the last token. Fixed.","codeBlocks":"[{\"languageId\":\"typescript\",\"content\":\"export const x = 2\"}]","modelInfo":{"modelName":"claude-4.6-sonnet"},"createdAt":"2026-11-20T10:00:09.000Z","requestId":"req-1","tokenCount":{"inputTokens":0,"outputTokens":0}}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:aaaaaaaa-0000-4000-8000-000000000001:a1', '{"_v":3,"type":2,"bubbleId":"a1","text":"","thinking":{"text":"Look at the parser first.","signature":"sig"},"toolFormerData":{"tool":15,"toolCallId":"toolu_1","name":"read_file","status":"completed","rawArgs":"{\"path\":\"src/parser.ts\"}","result":"{\"contents\":\"export const x = 1\"}"},"modelInfo":{"modelName":"claude-4.6-sonnet"},"createdAt":"2026-11-20T10:00:05.000Z","requestId":"req-1","tokenCount":{"inputTokens":0,"outputTokens":0}}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:aaaaaaaa-0000-4000-8000-000000000001:u2', '{"_v":3,"type":1,"bubbleId":"u2","text":"Run the tests","createdAt":"2026-11-20T10:01:00.000Z","requestId":"req-2","tokenCount":{"inputTokens":0,"outputTokens":0}}');
INSERT INTO cursorDiskKV VALUES ('composerData:aaaaaaaa-0000-4000-8000-000000000001', '{"_v":3,"composerId":"aaaaaaaa-0000-4000-8000-000000000001","name":"Fix the parser","createdAt":1795168800000,"lastUpdatedAt":1795168870000,"modelConfig":{"modelName":"claude-4.6-sonnet"},"fullConversationHeadersOnly":[{"bubbleId":"u1","type":1},{"bubbleId":"a1","type":2},{"bubbleId":"a2","type":2},{"bubbleId":"u2","type":1},{"bubbleId":"a3","type":2}],"promptTokenBreakdown":{"totalUsedTokens":12000},"contextTokensUsed":12000,"latestChatGenerationUUID":"req-2","usageData":{}}');

-- B: an older-build chat with real token counts, in no workspace and with no header list.
-- The reply row is inserted first; createdAt puts it second. The prompt row is JSON text stored as a BLOB.
INSERT INTO cursorDiskKV VALUES ('bubbleId:bbbbbbbb-0000-4000-8000-000000000002:b2', '{"type":2,"bubbleId":"b2","text":"It sorts the list in place.","modelInfo":{"modelName":"gpt-5"},"createdAt":"2025-06-15T09:00:04.000Z","requestId":"req-b","tokenCount":{"inputTokens":0,"outputTokens":900}}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:bbbbbbbb-0000-4000-8000-000000000002:b1', CAST('{"type":1,"bubbleId":"b1","text":"Explain this function","createdAt":"2025-06-15T09:00:00.000Z","requestId":"req-b","tokenCount":{"inputTokens":6000,"outputTokens":0}}' AS BLOB));
INSERT INTO cursorDiskKV VALUES ('composerData:bbbbbbbb-0000-4000-8000-000000000002', '{"createdAt":1749978000000,"name":"Old chat"}');

-- C: a subagent conversation (subagentInfo), its reply stored as SQLite JSONB.
INSERT INTO cursorDiskKV VALUES ('composerData:cccccccc-0000-4000-8000-000000000003', '{"createdAt":1795168830000,"name":"Explore routes","subagentInfo":{"parentRequestId":"req-1"}}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:cccccccc-0000-4000-8000-000000000003:c1', '{"type":1,"bubbleId":"c1","text":"List the route files","createdAt":"2026-11-20T10:00:30.000Z"}');
INSERT INTO cursorDiskKV VALUES ('bubbleId:cccccccc-0000-4000-8000-000000000003:c2', jsonb('{"type":2,"bubbleId":"c2","text":"routes/health.ts","modelInfo":{"modelName":"composer-1"},"createdAt":"2026-11-20T10:00:35.000Z"}'));

-- Bubbles whose conversation id holds a newline and has no composerData row (codeburn cursor.ts L270-289).
INSERT INTO cursorDiskKV VALUES ('bubbleId:task-call_x' || char(10) || 'fc_y:t1', '{"type":2,"bubbleId":"t1","text":"Subtask done.","createdAt":"2026-11-20T10:00:40.000Z"}');

-- The agent stream: a known prefix, not read.
INSERT INTO cursorDiskKV VALUES ('agentKv:blob:0f0f', '{"role":"user","content":"Fix the failing parser test","providerOptions":{"cursor":{"requestId":"req-1"}}}');
INSERT INTO ItemTable VALUES ('cursorAuth/cachedEmail', 'not read');
