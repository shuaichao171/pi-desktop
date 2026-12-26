// node tests/fixtures/model-settings/run.mjs --run --scenario=../composer-controls/attachments-layout.mjs
function installDraft(count) {
  const snapshot = window.__modelReview.snapshot;
  // Empty conversations have their own scrollable layout. Exercise a real transcript.
  snapshot.messages = [
    { id: 'request', order: 0, role: 'user', text: '对比这些文档的设计要求。', status: 'done' },
    { id: 'reply', order: 1, role: 'assistant', text: '请添加文档，我会汇总共同要求并标出差异。', status: 'done' },
  ];
  snapshot.historyTotal = snapshot.messages.length;
  const attachments = Array.from({ length: count }, (_, i) => ({
    id: 'chapter-' + i, version: 1, kind: 'text', mimeType: 'text/plain', size: 12,
    name: '第' + String(i + 1).padStart(2, '0') + '章-桌面工作台交互设计与布局说明.md',
  }));
  window.piDesktop.getInputDraft = async () => ({ version: 1, text: '先列出共同要求。', attachments, missing: [] });
  window.piDesktop.readInputAttachment = async (_, id) => ({
    ...attachments.find(item => item.id === id), text: '设计说明',
  });
}

function measureLayout() {
  const strip = document.querySelector('.pd-composer-attachments');
  const cards = [...strip.querySelectorAll('.pd-composer-attachment')];
  const last = cards.at(-1);
  const bounds = strip.getBoundingClientRect();
  const visible = selector => {
    const node = document.querySelector(selector);
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight
      && box.left >= 0 && box.right <= innerWidth
      && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  };
  return {
    transcript: document.querySelector('.pd-transcript').clientHeight,
    editor: visible('.pd-composer-shell textarea:enabled'),
    send: visible('.pd-send-button[data-action="send"]:enabled'),
    singleRow: cards.every(card => card.offsetTop === last.offsetTop) && strip.scrollHeight <= strip.clientHeight + 1,
    overflow: strip.scrollWidth > strip.clientWidth + 1,
    lastFocused: last.contains(document.activeElement),
    lastVisible: last.getBoundingClientRect().left >= bounds.left - 1 && last.getBoundingClientRect().right <= bounds.right + 1,
    scrollLeft: strip.scrollLeft,
  };
}

export default async function attachmentLayout(review) {
  const layout = `(${measureLayout.toString()})()`;
  const load = async count => {
    await review.reloadWithFixture(`(${installDraft.toString()})(${count})`);
    await review.waitFor(`document.querySelectorAll('.pd-composer-attachment').length === ${count}
      && document.querySelector('[data-message-id="reply"]')
      && document.querySelector('.pd-composer-shell textarea:enabled')?.value === '先列出共同要求。'
      && Boolean(document.querySelector('.pd-send-button[data-action="send"]:enabled'))`);
    await review.settle();
  };
  const check = async (name, overflow) => {
    await review.record(name, layout);
    await review.screenshot(name);
    await review.assert(`(() => {
      const m = ${layout};
      return m.transcript > 100 && m.editor && m.send && m.singleRow && m.overflow === ${overflow};
    })()`, `${name}: the attachment row preserves the transcript, editor and send button`);
  };

  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(680, 520);
  await load(12);
  await check('attachments-small-window', true);
  const nav = '.pd-attachment-navigation';
  await review.assert(`document.querySelector('${nav} button:first-of-type').disabled && document.querySelector('${nav} span').textContent.includes('12')`, 'Overflow shows the count and disables the first back arrow');
  await review.click(nav + ' button:last-of-type');
  await review.waitFor(`${layout}.scrollLeft > 0 && !document.querySelector('${nav} button:first-of-type').disabled`);
  await review.click(nav + ' button:first-of-type');
  await review.waitFor(`${layout}.scrollLeft === 0`);
  const point = await review.evaluate(`(() => {
    const box = document.querySelector('.pd-composer-attachments').getBoundingClientRect();
    return { x: box.left + 25, y: box.top + 15 };
  })()`);
  await review.wheel(point.x, point.y, 120);
  await review.waitFor(`${layout}.scrollLeft > 0`);
  await review.click('.pd-composer-shell textarea');
  await review.evaluate('document.querySelector(".pd-composer-attachments").scrollLeft = 0');
  await review.waitFor(`${layout}.scrollLeft === 0 && !${layout}.lastVisible`);
  await review.key('Tab', { shift: true });
  await review.waitFor(`${layout}.lastFocused && ${layout}.lastVisible && ${layout}.scrollLeft > 0`);
  await review.screenshot('attachments-keyboard-end');

  await review.viewport(1440, 900);
  await review.waitFor(`${layout}.lastFocused && ${layout}.lastVisible && document.querySelector('${nav} button:last-of-type').disabled`);
  await check('attachments-wide', true);
  await load(2);
  await check('attachments-few', false);
  await review.assert(`!document.querySelector('${nav}')`, 'A row that fits needs no navigation');
}
