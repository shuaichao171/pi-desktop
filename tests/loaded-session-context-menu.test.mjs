import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const panel = read('../packages/ui/src/components/SidebarSessionPanel.tsx');
const region = read('../packages/ui/src/components/LoadedSessionsRegion.tsx');

test('loaded rows expose mouse and keyboard menus without navigating', () => {
 assert.match(region, /onContextMenu=\{\(event\) => \{ if \(!onMenu\) return; event.preventDefault\(\); event.stopPropagation\(\); onMenu\(row, event.currentTarget, \{ x: event.clientX, y: event.clientY \}\)/);
 assert.match(region, /event.key === 'ContextMenu' \|\| \(event.shiftKey && event.key === 'F10'\)/);
 assert.match(panel, /kind: 'loaded-session', workspace: row.cwd, path: row.path, anchor, point/);
});

test('loaded menu contains only custom commands and rename, with unsaved rename disabled', () => {
 const menu = panel.split("{popup.kind === 'loaded-session' && <>")[1].split('</>}')[0];
 assert.equal((menu.match(/menuItem\(/g) ?? []).length, 2);
 assert.match(menu, /sidebar.customCommand/);
 assert.match(menu, /sidebar.rename/);
 assert.match(menu, /disabled: !popup.path/);
 assert.match(panel, /submenu.key === 'custom' && \(popup.kind === 'project' \|\| popup.kind === 'loaded-session'\)/);
 assert.match(panel, /runCustomCommand\(workspace, entry.value\)/);
});

test('loaded rename uses its own form and saves the targeted session without tree navigation', () => {
 const form = panel.split("{popup.kind === 'rename-loaded-session' && <form")[1].split('</form>}')[0];
 assert.match(form, /updateSessionMeta\(target.path, \{ name: renameDraft.trim\(\) \}\)/);
 assert.match(form, /nativeEvent.isComposing/);
 assert.match(form, /setFormError\(message\)/);
 assert.doesNotMatch(form, /setRenaming\(|selectSession\(/);
});
