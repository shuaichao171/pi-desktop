// Simulate another window committing while the composer holds an older version.
export default async function draftConflict(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  const editor = '.pd-composer-shell textarea';
  const fixture = `
    window.__draft = { version: 1, text: 'Original', attachments: [], missing: [] };
    window.piDesktop.getInputDraft = async () => structuredClone(window.__draft);
    window.piDesktop.saveInputDraft = async request => {
      if (request.expectedVersion !== window.__draft.version) throw new Error('草稿已被其他窗口修改，请重新读取后合并');
      window.__draft.text = request.text;
      window.__draft.version++;
      return structuredClone(window.__draft);
    };
  `;
  await review.reloadWithFixture(fixture);
  await review.waitFor(`document.querySelector('${editor}')?.value === 'Original'`);
  await review.evaluate("Object.assign(window.__draft, { version: 2, text: 'Other window' })");
  await review.fill(editor, 'Local changes');
  await review.waitFor('!!document.querySelector("[data-draft-conflict]")');
  await review.assert(`document.querySelector('${editor}').value === 'Local changes'`, 'Unsaved text remains in the composer');
  await review.assert("window.__draft.version === 2 && window.__draft.text === 'Other window'", 'No stale version retry');
  await review.screenshot('composer-draft-conflict');
  await review.fill(editor, 'Keep editing while paused');
  await review.reloadWithFixture(fixture + "Object.assign(window.__draft, { version: 2, text: 'Other window' });");
  await review.waitFor(`document.querySelector('${editor}')?.value === 'Other window'`);
  await review.assert("window.__draft.version === 2 && window.__draft.text === 'Other window'", 'Reload must not submit the conflicted cache');
  await review.evaluate("Object.assign(window.__draft, { version: 3, text: 'Latest' })");
  await review.fill(editor, 'Out of date');
  await review.waitFor('!!document.querySelector("[data-draft-conflict] button")');
  await review.click('[data-draft-conflict] button');
  await review.waitFor(`document.querySelector('${editor}')?.value === 'Latest' && !document.querySelector('[data-draft-conflict]')`);
  await review.fill(editor, 'Resolved');
  await review.waitFor("window.__draft.version === 4 && window.__draft.text === 'Resolved'");
}
