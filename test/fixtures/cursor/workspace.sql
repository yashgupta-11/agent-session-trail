-- Synthetic per-workspace state.vscdb (User/workspaceStorage/<hash>/): the
-- composer list under the newer key name (codeburn cursor.ts L228-237).
CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
INSERT INTO ItemTable VALUES ('composer.composerHeaders', '{"allComposers":[{"composerId":"aaaaaaaa-0000-4000-8000-000000000001"},{"composerId":"cccccccc-0000-4000-8000-000000000003"}],"selectedComposerIds":[]}');
INSERT INTO ItemTable VALUES ('workbench.panel.height', '300');
