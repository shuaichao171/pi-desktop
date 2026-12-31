// G13 会话内查找（转录域扩展）：纯逻辑（匹配枚举=按转录顺序、工具标题、占位文本、循环切换/边界、空查询）+ UI 接线约定。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createToolOutputIndex, createTranscriptFindIndex, createTranscriptSearchText, transcriptFindMatches, toolFindText, toolFindOccurrences, stepFindIndex, omittedFindText, OMITTED_FIND_TEXT_LIMIT } from '../packages/ui/src/transcriptFind.ts';
import { searchableMessageText } from '../packages/ui/src/conversationState.ts';
import { buildConversationTimeline } from '../packages/ui/src/conversationTimeline.ts';

const msg = (id, order, role, text, extra = {}) => ({ id, order, role, text, status: 'done', ...extra });

function fixtures() {
	const messages = [
		msg('u1', 0, 'user', 'find the needle in settings'),
		msg('notice', 1, 'system', 'needle in a notice', { systemKind: 'extension-notice' }),
		msg('a1', 2, 'assistant', 'looking at **needle** first'),
		msg('u2', 6, 'user', 'nothing here'),
	];
	const activities = [
		{ id: 't1', order: 3, tool: 'bash', title: 'bash(grep needle src)', status: 'done', command: 'grep needle src' },
		{ id: 't2', order: 4, tool: 'read', title: 'read', status: 'done', files: ['needle/notes.md', 'other.txt'] },
		{ id: 't3', order: 5, tool: 'subagent', title: 'subagent', status: 'done', subagent: { agent: 'reviewer', task: 'needle the plan' } },
	];
	return { messages, activities, timeline: buildConversationTimeline(messages, activities, []) };
}

test('a frequent term in one long message can be counted and navigated past the argument limit', () => {
	const messages = [msg('large', 0, 'user', '甲'.repeat(160_000)), msg('next', 1, 'user', '甲')];
	const matches = transcriptFindMatches(buildConversationTimeline(messages, [], []), messages, [], '甲');
	assert.equal(matches.length, 160_001);
	assert.equal(matches.at(-2).ordinal, 159_999);
	assert.equal(matches.at(-1).messageId, 'next');
});

test('the live find index agrees with full enumeration across Markdown, titles and repeated Unicode hits', () => {
	const { messages, activities } = fixtures();
	messages.unshift(msg('tool:t1', -1, 'user', 'needle'));
	messages.push(msg('user:1:2', 7, 'user', '😺İ. 𐐀 aA |'.repeat(530)));
	messages.push(msg('中文', 9, 'user', '第一条。第二条。'.repeat(130)));
	messages.push(msg('md:76', 8, 'assistant', '**nee**dle and [needle](https://example.invalid)'));
	activities.push({ id: 'more:42', order: 9, tool: 'bash', title: 'bash', command: 'needle '.repeat(280), status: 'done' });
	const timeline = buildConversationTimeline(messages, activities, []);
	for (const term of ['needle', '  A ', '𐐨', '.', '|', '😺İ', '条。', 'absent', '   ']) {
		const index = createTranscriptFindIndex(term)(timeline, messages, activities);
		const all = transcriptFindMatches(timeline, messages, activities, term);
		assert.equal(index.length, all.length);
		assert.deepEqual(index.messageIds, new Set(all.filter(hit => hit.kind === 'message').map(hit => hit.messageId)));
		assert.deepEqual(index.turnIds, new Set(all.filter(hit => hit.kind === 'tool').map(hit => hit.turnId)));
		for (const [position, expected] of all.entries()) {
			assert.deepEqual(index.at(position), expected);
			assert.equal(index.indexOf(expected.key), position);
		}
		assert.equal(index.at(-1), undefined);
		assert.equal(index.at(all.length), undefined);
		assert.equal(index.indexOf(null), -1);
		assert.equal(index.indexOf('missing:0'), -1);
	}
});

test('editing a search reuses rendered Markdown but never the hits or a different message with the same id', () => {
	const { timeline, messages, activities } = fixtures();
	let parses = 0;
	const text = createTranscriptSearchText(message => { parses++; return searchableMessageText(message); });
	const search = term => createTranscriptFindIndex(term, text)(timeline, messages, activities);
	assert.equal(search('absent').length, 0);
	const first = search('looking at needle');
	assert.equal(first.at(0).messageId, 'a1');
	assert.equal(search('**').length, 0);
	assert.equal(parses, 1);
	messages[2].text = 'another **answer**';
	assert.equal(search('answer').at(0).start, 8);
	assert.equal(search('looking').length, 0);
	assert.equal(parses, 2);
	messages[2] = { ...messages[2], text: 'a different session' };
	assert.equal(search('answer').length, 0);
	assert.equal(parses, 3);
	messages[2].role = 'user';
	messages[2].text = '**answer**';
	assert.equal(search('**').length, 2);
	assert.equal(first.at(0).start, 0);
});

test('selection follows text offsets when history is prepended or a live message changes', () => {
	const search = createTranscriptFindIndex('x');
	const body = msg('pasted:log', 1, 'user', 'x '.repeat(160_000));
	const tail = msg('reply', 2, 'assistant', '**x**!');
	const messages = [body, tail];
	const refresh = () => search(buildConversationTimeline(messages, [], []), messages, []);
	const first = refresh();
	const selected = first.at(159_999);
	assert.equal(selected.start, 319_998);
	assert.equal(first.indexOf('pasted:log:319999'), -1);
	assert.equal(first.indexOf('pasted:log:320000'), -1);
	assert.equal(first.indexOf('pasted:log:0'), 0);
	messages.unshift(msg('older', 0, 'user', 'XXX'));
	tail.text = 'new reply';
	const second = refresh();
	assert.equal(second.length, 160_003);
	assert.equal(second.indexOf(selected.key), 160_002);
	assert.deepEqual(second.at(160_002), selected);
	assert.equal(second.indexOf(first.at(160_000).key), -1);
	assert.equal(first.at(160_000).messageId, 'reply');
	messages.splice(1, 1);
	assert.equal(refresh().indexOf(selected.key), -1);
});

test('tool find text joins the tool kind and title line without bridging phrases', () => {
	assert.equal(toolFindText({ id: 'x', order: 0, tool: 'bash', title: 'bash(pnpm test)', status: 'done', command: 'pnpm test' }), 'bash\npnpm test');
	assert.equal(toolFindText({ id: 'x', order: 0, tool: 'read', title: 'read(src/a.ts)', status: 'done' }), 'read\nsrc/a.ts');
	assert.equal(toolFindText({ id: 'x', order: 0, tool: 'read', title: 'read', status: 'done', files: ['a.ts', 'b.ts'] }), 'read\na.ts, b.ts');
	// The kind and the title are separate lines: a phrase cannot match across both.
	assert.equal(toolFindText({ id: 'x', order: 0, tool: 'read', title: 'read(src/a needle)', status: 'done' }).includes('read src'), false);
	const sub = toolFindText({ id: 'x', order: 0, tool: 'subagent', title: 'subagent', status: 'done', subagent: { agent: 'reviewer', task: 'check the plan' } });
	assert.equal(sub, 'subagent\nreviewer\ncheck the plan');
});

test('the find domain enumerates messages and tool titles in transcript order', () => {
	const { messages, activities, timeline } = fixtures();
	const matches = transcriptFindMatches(timeline, messages, activities, 'needle');
	// u1 message text, a1 markdown-normalized text, then the three tool title hits — the extension notice never matches.
	assert.deepEqual(matches.map((m) => m.kind), ['message', 'message', 'tool', 'tool', 'tool']);
	assert.deepEqual(matches.filter((m) => m.kind === 'message').map((m) => m.messageId), ['u1', 'a1']);
	const toolHits = matches.filter((m) => m.kind === 'tool');
	assert.deepEqual(toolHits.map((m) => m.activityId), ['t1', 't2', 't3']);
	// Tool hits address the owning turn, whose fold hides the title row.
	const turnIds = new Set(toolHits.map((m) => m.turnId));
	assert.equal(turnIds.size, 1);
	assert.ok(timeline.some((entry) => entry.kind === 'turn' && turnIds.has(entry.id)));
	assert.ok(toolHits.every((m) => m.key.startsWith(`tool:${m.activityId}:`)));
	// Every key is unique so stepping can address each occurrence.
	assert.equal(new Set(matches.map((m) => m.key)).size, matches.length);
});

test('find matches stay per-message: multiple hits in one message keep their ordinals, empty queries match nothing', () => {
	const messages = [msg('m1', 0, 'assistant', 'needle one and needle two')];
	const timeline = buildConversationTimeline(messages, [], []);
	const matches = transcriptFindMatches(timeline, messages, [], 'NeEdLe');
	assert.equal(matches.length, 2, 'case-insensitive substring matching');
	assert.deepEqual(matches.filter((m) => m.kind === 'message').map((m) => m.ordinal), [0, 1]);
	assert.deepEqual(transcriptFindMatches(timeline, messages, [], ''), []);
	assert.deepEqual(transcriptFindMatches(timeline, messages, [], '   '), []);
	assert.deepEqual(toolFindOccurrences({ id: 't', order: 0, tool: 'read', title: 'read(a)', status: 'done' }, '  ', 'turn'), []);
});

test('tool occurrences count every hit inside one activity title', () => {
	const activity = { id: 't9', order: 0, tool: 'bash', title: 'bash(echo needle && echo needle)', status: 'done', command: 'echo needle && echo needle' };
	const hits = toolFindOccurrences(activity, 'needle', 'turn:1');
	assert.equal(hits.length, 2);
	assert.deepEqual(hits.map((h) => h.ordinal), [0, 1]);
	assert.deepEqual(hits.map((h) => h.turnId), ['turn:1', 'turn:1']);
});

test('output search is explicit, follows each occurrence past the preview and keeps selection across paging', () => {
	const { messages, activities } = fixtures();
	const marker = '[TS2322]';
	activities[0].detail = 'x'.repeat(14000) + marker + ' another ' + marker.toLowerCase();
	activities[0].detailTruncated = true;
	activities[2].detail = '🔍' + marker;
	const timeline = buildConversationTimeline(messages, activities, []);
	assert.equal(transcriptFindMatches(timeline, messages, activities, marker).length, 0);
	const search = createToolOutputIndex(marker);
	const found = search(timeline, activities);
	assert.equal(found.length, 3);
	assert.equal(found.truncated, true);
	assert.equal(found.at(0).start, 14000);
	assert.equal(found.at(1).ordinal, 1);
	assert.equal(found.at(2).activityId, 't3');
	assert.equal(found.at(2).start, 2);
	assert.equal(found.at(3), undefined);
	assert.equal(found.turnIds.size, 1);
	const older = [{ ...activities[0], id: 'prior:id', order: -1, detail: marker }, ...activities];
	const reloaded = search(buildConversationTimeline(messages, older, []), older);
	assert.equal(reloaded.indexOf(found.at(1).key), 2);
	assert.equal(reloaded.indexOf(reloaded.at(0).key), 0);
	assert.equal(createToolOutputIndex('   ')(timeline, activities).length, 0);
	activities[0] = { ...activities[0], detail: 'new' };
	assert.equal(search(timeline, activities).length, 1);
});

test('common tool output queries retain exact counts without allocating a record per match', () => {
	const { messages, activities, timeline } = fixtures();
	activities[0].detail = 'a'.repeat(48000);
	const found = createToolOutputIndex('a')(timeline, activities);
	assert.equal(found.length, 48000);
	assert.equal(found.at(found.length - 1).start, 47999);
	assert.equal(found.at(found.length - 1).end, 48000);
});

test('stepping wraps in both directions and clamps degenerate cases', () => {
	assert.equal(stepFindIndex(0, 5, 1), 1);
	assert.equal(stepFindIndex(4, 5, 1), 0, 'forward wraps to the first match');
	assert.equal(stepFindIndex(0, 5, -1), 4, 'backward wraps to the last match');
	assert.equal(stepFindIndex(2, 5, -1), 1);
	assert.equal(stepFindIndex(0, 1, 1), 0);
	assert.equal(stepFindIndex(0, 1, -1), 0, 'a single match steps onto itself');
	assert.equal(stepFindIndex(0, 0, 1), 0, 'no matches: no movement');
	assert.equal(stepFindIndex(9, 3, 1), 1, 'a stale index clamps to the first match, then steps');
	assert.equal(stepFindIndex(-4, 3, -1), 2);
});

test('omitted placeholder text joins the folded domain and caps for screen-reader brevity', () => {
	assert.equal(omittedFindText([]), null);
	assert.equal(omittedFindText(['', '   ', '\n']), null);
	assert.equal(omittedFindText(['bash\ngrep needle src', 'needle answer text']), 'bash\ngrep needle src\nneedle answer text');
	const long = 'x'.repeat(OMITTED_FIND_TEXT_LIMIT + 50);
	const capped = omittedFindText([long]);
	assert.equal(capped.length, OMITTED_FIND_TEXT_LIMIT + 1);
	assert.ok(capped.endsWith('…'));
	// The cap limits the DOM placeholder only; findability stays data-driven.
	const tail = 'needle-tail';
	const longMessage = [msg('m', 0, 'assistant', `${'x'.repeat(OMITTED_FIND_TEXT_LIMIT + 50)}${tail}`)];
	assert.equal(transcriptFindMatches(buildConversationTimeline(longMessage, [], []), longMessage, [], tail).length, 1, 'a hit past the placeholder cap still matches');
});

test('find wiring keeps folded turns findable: placeholders, turn rows and reset are wired (UI conventions)', () => {
	const chatView = readFileSync(new URL('../packages/ui/src/components/ChatView.tsx', import.meta.url), 'utf8');
	assert.ok(chatView.includes('createTranscriptFindIndex('), 'the live find bar uses the indexed domain');
	assert.ok(chatView.includes('stepFindIndex('), 'stepping uses the wrap-around helper');
	assert.ok(chatView.includes('setFindFocusTick'), 'repeated Ctrl+F re-focuses the open bar');
	assert.ok(chatView.includes('entryContainsRow'), 'virtualized jumps resolve turn rows too');
	assert.ok(chatView.includes('activeFindTurnId'), 'tool-title hits own the current-match state');
	assert.ok(chatView.includes('const findOpen = findOwner === reviewOwner'), 'an outgoing query cannot search the next transcript before the effect runs');
	assert.ok(/useEffect\(\(\) => \{ setFindOwner\(null\); setFindQuery\(''\); setFindKey\(null\); setFindScope\('conversation'\); \}, \[reviewOwner\]\)/.test(chatView), 'session switches clear find state and reset the output scope');
	const turn = readFileSync(new URL('../packages/ui/src/components/ConversationTurn.tsx', import.meta.url), 'utf8');
	assert.ok(turn.includes('data-find-omitted'), 'folded turns render the sr-only omitted placeholder');
	assert.ok(turn.includes('omittedFindText('), 'placeholder text comes from the shared pure helper');
	assert.ok(turn.includes('findTurnIds.has(entry.id)'), 'the turn consults the tool-title match index');
	assert.ok(turn.includes('!findIds.has(reveal.id)'), 'temporary find jumps do not persist a manual disclosure choice');
	assert.ok(turn.includes('data-turn-id={entry.id}'), 'turn sections expose a jumpable row id');
	const find = readFileSync(new URL('../packages/ui/src/components/TranscriptFind.tsx', import.meta.url), 'utf8');
	assert.ok(find.includes('focusRequest'), 'the bar re-focuses on rising focus requests');
	const css = readFileSync(new URL('../packages/ui/src/components/conversationTurn.css', import.meta.url), 'utf8');
	assert.ok(css.includes('.pd-find-omitted'), 'the placeholder is visually hidden');
	assert.match(css, /\.pd-find-omitted \{[^}]*user-select:none/, 'the placeholder never lands in copied transcript text');
	assert.ok(css.includes('.pd-conversation-turn.is-find-match'), 'turns with hits get a match outline');
});
