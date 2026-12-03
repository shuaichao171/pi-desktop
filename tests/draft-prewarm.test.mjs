import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftPrewarmer } from '../packages/ui/src/draftPrewarm.ts';

function fixture() {
	let sequence = 0;
	const pending = new Map(), calls = [];
	const warmer = createDraftPrewarmer(run => { const id = ++sequence; pending.set(id, run); return id; }, id => pending.delete(id));
	const update = (key, text) => warmer.update(key, Boolean(text.trim()), () => calls.push(key));
	const flush = () => { const work = [...pending.values()]; pending.clear(); work.forEach(run => run()); };
	return { warmer, pending, calls, update, flush };
}

test('typing coalesces without postponing the first warmup or warming the same scope again', () => {
	const f = fixture();
	f.update('one', 'a');
	const first = [...f.pending.keys()];
	f.update('one', 'ab');
	assert.deepEqual([...f.pending.keys()], first);
	f.flush(); f.update('one', 'abc'); f.flush();
	assert.deepEqual(f.calls, ['one']);
});

test('clearing input, leaving a session and disposing cancel queued work', () => {
	const f = fixture();
	f.update('one', 'a'); f.update('one', '  '); f.flush();
	assert.deepEqual(f.calls, []);
	f.update('one', 'b'); f.update('two', 'c'); f.flush();
	assert.deepEqual(f.calls, ['two']);
	f.update('three', 'd'); f.update(null, 'd'); f.flush();
	f.update('four', 'e'); f.warmer.dispose(); f.flush();
	assert.deepEqual(f.calls, ['two']);
});
