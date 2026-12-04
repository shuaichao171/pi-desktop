import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundSubagentImages, projectSubagentMessage } from '../packages/agent/src/subagentTranscript.ts';

test('inspect message projection preserves plain text compatibility and genuine image-only replies', () => {
	assert.deepEqual(projectSubagentMessage({ role: 'assistant', text: 'Legacy reply' }), { message: { role: 'assistant', text: 'Legacy reply' }, truncated: false });
	const raw = { id: 'view', role: 'tool', text: '', tool: { name: 'read', title: 'Look', status: 'done', files: ['sprite.png'] }, images: [{ mimeType: 'image/png', data: 'aW1hZ2U=', name: 'Sprite' }] };
	const projected = projectSubagentMessage(raw);
	assert.deepEqual(projected.message, raw);
	projected.message.images[0].name = 'Changed'; projected.message.tool.files.push('wrong.png');
	assert.equal(raw.images[0].name, 'Sprite'); assert.deepEqual(raw.tool.files, ['sprite.png']);
	assert.equal(projectSubagentMessage({ text: '   ' }).message, undefined);
	assert.equal(projectSubagentMessage({ images: raw.images }).message.text, '');
});

test('inspect projection caps output and excludes unsupported or malformed image payloads', () => {
	const source = { text: 'abcdef', tool: { name: 'bash', status: 'unknown', output: '123456', command: 'echo test' }, images: [
		{ mimeType: 'image/svg+xml', data: 'c3Zn' }, { mimeType: 'image/png', data: 'not base64!' }, { mimeType: 'image/png', data: 'data:image/png;base64,YQ==' },
	] };
	const result = projectSubagentMessage(source, 4);
	assert.equal(result.truncated, true); assert.equal(result.message.text, 'abcd');
	assert.equal(result.message.tool.output, '1234'); assert.equal(result.message.tool.status, undefined);
	assert.equal(result.message.images, undefined);
	const messages = Array.from({ length: 9 }, (_, index) => ({ text: String(index), images: [{ mimeType: 'image/png', data: 'YQ==' }] }));
	assert.equal(boundSubagentImages(messages).truncated, true);
	assert.equal(messages[0].images, undefined); assert.equal(messages.at(-1).images.length, 1);
});
