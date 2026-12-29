import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { remarkResultFiles } from '../packages/ui/src/resultFileReferences.ts';
import { splitMarkdownRows } from '../packages/ui/src/markdownRows.ts';
import { advanceStreamingMarkdown, completedCodePiece, splitStreamingMarkdown } from '../packages/ui/src/streamingMarkdown.ts';
import { remarkWindowsPathEscapes } from '../packages/ui/src/windowsPathEscapes.ts';

const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
const uiModule = (path) => import(new URL(`../packages/ui/node_modules/${path}`, import.meta.url).href);
const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);
const Markdown = (await uiModule('react-markdown/index.js')).default;
const remarkGfm = (await uiModule('remark-gfm/index.js')).default;
const render = (children) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkWindowsPathEscapes, remarkResultFiles], children }));

// Blocks chosen to end, continue or swallow their neighbours in every combination.
const blocks = [
	'# Title', 'Setext\n===', 'Plain **bold** text\nsecond line', '**Bold** opening', '2026 年的说明', '3.5 倍', '---', '***', '* * *',
	'- one\n- two', '- loose\n\n- item', '  continued under a list', '    indented code', '\ttabbed', '1. first\n2. second', '3) third', '+ plus', '-', '1.',
	'1. step\n\n   ```bash\n   npm test\n\n   # not a heading\n   ```', '- a\n  ```js\n  unclosed', '- ```\n  x', '   ```\n   offset\n   ```', '    ```\n    code\n    ```',
	'```ts\nconst a = 1;\n\n# comment\n- text\n```', '```\nunclosed\n\n# inside', '~~~\n```\n\nstill code\n~~~', '````md\n```\n\ntext\n```\n````', '``` not `a` fence', '```',
	'> quote\n> more', '> ```\n> code', '> - nested\n>\n> after', '| a | b |\n| - | - |\n| 1 | 2 |', '<div>\n\ninside', '</div>', '<pre>\n\nraw\n\n</pre>', '<!-- open\n\ncomment -->', 'text <!-- inline',
	'[ref] and [^1]', '[k\\]] and [two words]', '[link](docs/a.md) E:\\proj\\.github\\ci.yml `src/a.ts:3`', '- [ ] task', 'a\\\nb', '\\# escaped', '$$\nx\n\ny\n$$',
];
const definitions = ['[ref]: https://example.com', '[^1]: a note', '> [ref]: /quoted', '- [ref]: /listed', '[k\\]]: /escaped', '[two\nwords]: /wrapped', '> [two\n> words]: /quoted'];

/** Small deterministic generator, so a failure can be reproduced from its seed. */
function randomDocument(seed) {
	let state = seed * 2654435761 >>> 0;
	const next = (limit) => { state = Math.imul(state ^ state >>> 15, 2246822519) + 0x9e3779b9 >>> 0; return (state >>> 8) % limit; };
	const parts = [];
	for (let count = 3 + next(8); count > 0; count--) {
		parts.push(next(25) === 0 ? definitions[next(definitions.length)] : blocks[next(blocks.length)], next(5) === 0 ? '\n' : next(6) === 0 ? '\n\n\n' : '\n\n');
	}
	const text = parts.join('');
	return next(8) === 0 ? text.replaceAll('\n', '\r\n') : text;
}

test('pieces of a streamed reply render exactly like the whole reply', () => {
	let split = 0;
	for (let seed = 1; seed <= 4000; seed++) {
		const text = randomDocument(seed);
		const pieces = splitStreamingMarkdown(text, 1);
		assert.equal(pieces.join(''), text);
		if (pieces.length === 1) continue;
		split++;
		assert.equal(pieces.map(render).filter(Boolean).join('\n'), render(text), `seed ${seed}: ${JSON.stringify(pieces)}`);
	}
	assert.ok(split > 1500, `the generator must exercise splitting (${split})`);
});

test('a definition whose name is escaped or wrapped still reaches links far above it', () => {
	const filler = 'Ordinary reply text that is long enough to be cut. '.repeat(14);
	for (const [link, definition] of [['[k\\]]', '[k\\]]: /target'], ['[long label]', '[long\nlabel]: /target'], ['[a b c]', '[a\nb\nc]: /target']]) {
		const text = `See ${link} first.\n\n${filler}\n\nMore.\n\n${definition}\n`;
		assert.match(render(text), /href="\/target"/);
		assert.equal(splitStreamingMarkdown(text).map(render).filter(Boolean).join('\n'), render(text));
	}
	assert.ok(splitStreamingMarkdown(`[open bracket\n\n${filler}\n\nMore.\n\nend]: text`).length > 1, 'a blank line ends the name');
});

test('finished pieces never change while the reply grows, unless a definition arrives', () => {
	for (let seed = 1; seed <= 400; seed++) {
		const text = randomDocument(seed);
		let previous = [];
		for (let end = 1; end <= text.length; end++) {
			const pieces = splitStreamingMarkdown(text.slice(0, end), 1);
			if (pieces.length === 1 && previous.length > 1) break; // A definition applies to the whole reply.
			assert.deepEqual(pieces.slice(0, previous.length - 1), previous.slice(0, -1), `seed ${seed} at ${end}`);
			previous = pieces;
		}
	}
});

test('a growing multi-paragraph reply retains its pieces without pinning every previous prefix', () => {
	// Isolate the live heap from the test runner and other Markdown parser tests.
	const source = new URL('../packages/ui/src/streamingMarkdown.ts', import.meta.url).href;
	const result = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', `
		import { advanceStreamingMarkdown } from ${JSON.stringify(source)};
		import assert from 'node:assert/strict';
		global.gc();
		const before = process.memoryUsage().heapUsed;
		let frame;
		const rendered = [];
		for (let i = 0; i < 400; i++) {
			const paragraph = '段落 ' + i + ' ' + '长文🌱'.repeat(160) + '\\r\\n\\r\\n';
			frame = advanceStreamingMarkdown((frame?.text ?? '') + paragraph, frame);
			// React.memo keeps the original prop when the next string compares equal.
			frame.pieces.forEach((piece, index) => {
				if (rendered[index] !== piece) rendered[index] = piece;
			});
		}
		global.gc();
		const retained = process.memoryUsage().heapUsed - before;
		assert.equal(frame.pieces.length, 400);
		assert.equal(frame.pieces.join(''), frame.text);
		assert.equal(rendered.join(''), frame.text);
		console.log(retained);
	`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
	// Under 1 MiB of actual text vs. about 100 MiB if every prefix survives.
	assert.ok(Number(result.trim()) < 32 * 1024 * 1024, 'retained bytes: ' + result.trim());
});

test('800 streamed code lines keep one Markdown header and scan each complete line once', t => {
	let lineReads = 0, changedInput = 0;
	class TrackedReply extends String {
		indexOf(needle, start) {
			if (needle === '\n') lineReads++;
			return super.indexOf(needle, start);
		}
	}
	const header = '~~~ts\n';
	const lines = Array.from({ length: 800 }, (_, i) => `const value${i} = ${i};\n`);
	let text = '';
	for (const delta of [header, ...lines]) {
		text += delta;
		splitStreamingMarkdown(new TrackedReply(text));
	}
	const fullReads = lineReads;
	lineReads = 0;
	text = header;
	let frame = advanceStreamingMarkdown(new TrackedReply(text));
	for (const [i, line] of lines.entries()) {
		text += line;
		const next = advanceStreamingMarkdown(new TrackedReply(text), frame);
		// The memoized MarkdownPiece only receives the header while the block is open.
		if (frame.pieces.at(-1) !== next.pieces.at(-1)) changedInput += next.pieces.at(-1).length;
		assert.equal(next.openCode.lineCount, i + 1);
		assert.equal(next.openCode.source, text.slice(header.length, -1));
		assert.equal(next.checkpoint.offset, text.length);
		frame = next;
	}
	assert.equal(lineReads, 801);
	assert.ok(fullReads > lineReads * 300);
	assert.equal(changedInput, 0);
	assert.deepEqual(frame.pieces, [header]);
	const closed = advanceStreamingMarkdown(text + '~~~', frame);
	assert.equal(closed.openCode, null);
	assert.deepEqual(closed.pieces, [text + '~~~']);
	const prose = advanceStreamingMarkdown(closed.text + '\nNext step', closed);
	assert.deepEqual(prose.pieces, [closed.text + '\n', 'Next step']);
	t.diagnostic(`Opener and 800 updates: ${fullReads} full-scan vs ${lineReads} incremental line lookups, ${header.length} stable Markdown characters`);
});

test('only a matching top-level closing fence can reuse a large literal body', () => {
	const source = 'const item = "<example> & ~~~";\n'.repeat(1400) + '\n\n';
	const header = '说明。\n\n~~~~ts\n';
	const collapsed = completedCodePiece(header + source + '  ~~~~~\t\n');
	assert.equal(collapsed.header, header);
	assert.equal(collapsed.code.offset, header.indexOf('~~~~ts'));
	assert.equal(collapsed.code.source, source);
	assert.equal(collapsed.code.lineCount, undefined);
	for (const end of ['~~~', '\x60\x60\x60\x60', '~~~~ comment', '    ~~~~', '~~~~\nnext paragraph', '~~~~\u00a0']) {
		assert.equal(completedCodePiece(header + source + end), null);
	}
	for (const start of ['  ~~~~ts\n', '> ~~~~ts\n', '~~~ts\n~~~\n', '<pre>\n~~~~\n', '~~~~ts\r\n']) {
		assert.equal(completedCodePiece(start + source + '~~~~\n'), null);
	}
	assert.equal(completedCodePiece('\x60\x60\x60js\n' + source + '\x60\x60\x60\n').code.source, source);
});

test('a partial close can become code, and competing appends never mutate the committed cursor', () => {
	const header = 'A paragraph. '.repeat(60) + '\n\n~~~~ts\r\n';
	const initial = advanceStreamingMarkdown(header + 'first\r');
	const unfinished = advanceStreamingMarkdown(initial.text + '\n~~~~', initial);
	assert.equal(unfinished.openCode, null);
	const continued = advanceStreamingMarkdown(unfinished.text + 'x\r\n\tlast\r\n', unfinished);
	assert.equal(continued.openCode.source, 'first\r\n~~~~x\r\n\tlast');
	assert.equal(continued.openCode.lineCount, 3);
	assert.equal(initial.openCode.source, 'first');
	assert.deepEqual(advanceStreamingMarkdown(initial.text + '\nsecond', initial), advanceStreamingMarkdown(initial.text + '\nsecond'));
	assert.equal(advanceStreamingMarkdown(initial.text, initial), initial);
	const replacement = 'A different answer.\n\n~~~js\nnew line\n';
	assert.deepEqual(advanceStreamingMarkdown(replacement, continued), advanceStreamingMarkdown(replacement));
	const closed = advanceStreamingMarkdown(continued.text + '  ~~~~~\t\n\nAfter.', continued);
	assert.equal(closed.openCode, null);
	assert.equal(closed.pieces.join(''), closed.text);
});

test('late definitions invalidate completed pieces and ambiguous code stays with the grammar', () => {
	const prose = '[two words] E:\\proj\\.github\\ci.yml\n\n' + 'More text. '.repeat(64) + '\n\nAfter.\n\n';
	const prefix = advanceStreamingMarkdown(prose);
	assert.ok(prefix.frozen > 0);
	const partial = advanceStreamingMarkdown(prose + '[two\nwor', prefix);
	const definition = advanceStreamingMarkdown(partial.text + 'ds]: /resolved\n', partial);
	assert.deepEqual(definition.pieces, [definition.text]);
	assert.match(render(definition.text), /href="\/resolved"/);
	for (const input of ['- item\n  ~~~js\n  x', '> ~~~\n> x', '<pre>\n~~~\nx', '~~~js\nx\0y', '~~~ts\nx\ry']) {
		const frame = advanceStreamingMarkdown(input, prefix);
		assert.equal(frame.openCode, null);
		assert.deepEqual(frame.pieces, [input]);
	}
});

test('incremental cuts match a fresh scan across partial Markdown syntax and mixed line endings', () => {
	for (let seed = 1; seed <= 180; seed++) {
		const text = 'Prefix. '.repeat(80) + '\n\n' + randomDocument(seed);
		let frame = advanceStreamingMarkdown(text.slice(0, 641));
		for (let end = 642; end <= text.length; end += 5) {
			const current = text.slice(0, end);
			frame = advanceStreamingMarkdown(current, frame);
			assert.deepEqual(frame, advanceStreamingMarkdown(current), `seed ${seed}, offset ${end}`);
		}
	}
});

test('dense row groups keep a stable prefix and fall back when another block can change the list', () => {
	const first = Array.from({ length: 33 }, (_, i) => '- 文件 src/file-' + i + '.ts').join('\n');
	const list = splitMarkdownRows(first);
	assert.equal(list.kind, 'ul');
	assert.equal(list.groups.length, 3);
	assert.deepEqual(splitMarkdownRows(first + ' continued').groups.slice(0, -1), list.groups.slice(0, -1));
	assert.equal(splitMarkdownRows(first + '\n-').groups.at(-1), '- 文件 src/file-32.ts\n-');
	for (const suffix of ['\n\n- new', '\n  - nested', '\n- [x] task', '\n- 1. child', '\n- ---',
		'\n- # heading', '\n- <b>HTML', '\n- [ref]: /target', '\n+ switched', '\n- ~~~ts', '\nparagraph']) {
		assert.equal(splitMarkdownRows(first + suffix), null, suffix);
	}
	const rows = '\n| a | src/file.ts |'.repeat(40);
	for (const invalid of ['| A | B |\n|---|', '| A | B |\n|oops|---|', '| A \\| B |\n|---|---|']) {
		assert.equal(splitMarkdownRows(invalid + rows), null);
	}
});

test('a growing reply re-parses only its last piece and keeps its blocks when it settles', async () => {
	const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
	const server = await createServer({ root: fileURLToPath(new URL('../packages/ui', import.meta.url)), configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' });
	try {
		const { ConversationMarkdown } = await server.ssrLoadModule('/src/components/ConversationMarkdown.tsx');
		const { StreamingContentContext } = await server.ssrLoadModule('/src/streamingContent.ts');
		const reply = Array.from({ length: 40 }, (_, index) => `## Part ${index}\n\nText for \`src/file${index}.ts\` with **emphasis** and a longer explanation of the change.\n\n- first\n- second\n`).join('\n');
		const markup = (streaming) => renderToStaticMarkup(createElement(StreamingContentContext.Provider, { value: streaming }, createElement(ConversationMarkdown, null, reply)));
		assert.equal(markup(true), markup(false));
		const renderReply = (text, streaming) => renderToStaticMarkup(createElement(StreamingContentContext.Provider, { value: streaming }, createElement(ConversationMarkdown, null, text)));
		const plain = '持续验证。'.repeat(1700);
		for (const text of [plain, '## 正文\n\n' + plain, plain + ' **尾部强调**', plain + ' http://localhost',
			plain + ' src/file.ts', plain + ' README', plain + ' &amp;', plain + '\n\n- list', '1) ' + plain, plain + '  ']) {
			assert.equal(renderReply(text, true), renderReply(text, false), text.slice(-36));
		}
		const repeated = (make) => Array.from({ length: 49 }, (_, i) => make(i)).join('\n');
		for (const dense of [
			repeated(i => '- 这里是 **文件** src/a' + i + '.ts'),
			'标题\n\n' + repeated(i => '+ Plain ~~term~~ ' + i) + '\n+ ',
			'## Header\n\n' + repeated(i => '* Visit [web](https://example.com/' + i + ')'),
			repeated(i => (i + 1) + '. 内容 ' + i + ' 包含 &amp;'),
			repeated(i => (i + 8) + ') Read E:\\dir\\.github\\file' + i + '.yml').replaceAll('\n', '\r\n'),
			'| left | right |\n|:--|--:|\n' + repeated(i => '| a\\|b | src/file-' + i + '.ts |'),
			'开始。\n\n| a | b |\n|---|---|\n' + repeated(i => '| ' + i + ' | **说明** |') + '\n|',
		]) {
			assert.ok(splitMarkdownRows(dense));
			assert.equal(renderReply(dense, true), renderReply(dense, false), dense.slice(0, 60));
		}
		for (const text of [
			'~~~js\nconst x = "<tag>&";\n',
			'~~~ts\nconst a = 1\n~~~\n\n~~~sh\n\tcat "E:\\proj\\.github\\ci.yml"\n',
			'E:\\proj\\.github\\ci.yml\r\n\r\n~~~ts\r\nfirst\r\nsecond\r\n\r\n',
			'- a list\n- another item\n\n~~~text\n- not a list\n\n[not]: /a',
			'~~~\n\n\n', '~~~ts\nx\n~~~\nAfter', '~~~ts\nx\n~~~abc', '~~~js\n' + 'let x = 123;\n'.repeat(800),
			'说明。\n\n~~~ts\n' + 'const message = "<tag>&";\n'.repeat(2000) + '\n\n~~~\n',
		]) assert.equal(renderReply(text, true), renderReply(text, false), text.slice(0, 100));
	} finally { await server.close(); }
	const reply = 'A paragraph of ordinary reply text that is long enough.\n\n'.repeat(400);
	const pieces = splitStreamingMarkdown(reply);
	assert.ok(pieces.length > 20);
	assert.ok(pieces.at(-1).length < 1500);
});
