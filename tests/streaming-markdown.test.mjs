import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { remarkResultFiles } from '../packages/ui/src/resultFileReferences.ts';
import { splitStreamingMarkdown } from '../packages/ui/src/streamingMarkdown.ts';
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

test('a growing reply re-parses only its last piece and keeps its blocks when it settles', async () => {
	const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
	const server = await createServer({ root: fileURLToPath(new URL('../packages/ui', import.meta.url)), configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' });
	try {
		const { ConversationMarkdown } = await server.ssrLoadModule('/src/components/ConversationMarkdown.tsx');
		const { StreamingContentContext } = await server.ssrLoadModule('/src/streamingContent.ts');
		const reply = Array.from({ length: 40 }, (_, index) => `## Part ${index}\n\nText for \`src/file${index}.ts\` with **emphasis** and a longer explanation of the change.\n\n- first\n- second\n`).join('\n');
		const markup = (streaming) => renderToStaticMarkup(createElement(StreamingContentContext.Provider, { value: streaming }, createElement(ConversationMarkdown, null, reply)));
		assert.equal(markup(true), markup(false));
	} finally { await server.close(); }
	const reply = 'A paragraph of ordinary reply text that is long enough.\n\n'.repeat(400);
	const pieces = splitStreamingMarkdown(reply);
	assert.ok(pieces.length > 20);
	assert.ok(pieces.at(-1).length < 1500);
});
