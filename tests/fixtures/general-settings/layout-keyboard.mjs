// node tests/fixtures/model-settings/run.mjs --run --scenario=../general-settings/layout-keyboard.mjs
export default async function settingsLayoutKeyboard(review) {
  await review.waitFor('window.__modelReview?.ready && !!document.querySelector(".pd-settings-entry")');
  await review.reducedMotion(true);
  await review.viewport(1440, 900);
  await review.click('.pd-settings-entry');
  const input = '.pd-settings-search input';
  const query = 'document.querySelector(".pd-settings-search input")';
  const results = 'document.querySelectorAll(".pd-settings-search-result")';
  const content = 'document.querySelector(".pd-settings-content")';
  const activeVisible = `(() => {
    const menu = document.querySelector('.pd-settings-nav');
    const nav = menu.getBoundingClientRect();
    const active = menu.querySelector('[aria-current="page"]').getBoundingClientRect();
    return active.left >= nav.left - 1 && active.right <= nav.right + 1
      && active.top >= nav.top - 1 && active.bottom <= nav.bottom + 1;
  })()`;
  const focus = async (key, expected) => {
    await review.key(key);
    await review.assert(`document.activeElement === ${expected}`, `${key} moves focus to ${expected}`);
  };

  await review.waitFor(`Boolean(${query})`);
  const balancedMetrics = `(() => {
    const controls = [...document.querySelectorAll('.pd-metrics-setting')];
    const rows = new Set(controls.map(button => button.offsetTop));
    return controls.length === 4 && [1, 2, 4].includes(rows.size)
      && controls.every(button => button.scrollWidth <= button.clientWidth + 1)
      && ${content}.scrollWidth <= ${content}.clientWidth + 1;
  })()`;
  await review.clickText('.pd-settings-nav button', '对话');
  await review.assert(balancedMetrics, 'Conversation metrics form complete rows on desktop');
  await review.assert(`document.querySelector('[data-setting="show-reasoning"]').closest('.pd-settings-group') !== document.querySelector('[data-setting="busy-input-behavior"]').closest('.pd-settings-group')`, 'Input and display preferences have separate groups');
  await review.screenshot('settings-conversation-groups');
  await review.fill(input, '字号');
  await review.assert(`${results}.length === 3`, 'Interface, code and command font sizes are all available');
  await review.assert(`['ArrowDown', 'Enter', 'Escape'].every(key => {
    const field = ${query};
    const event = new KeyboardEvent('keydown', { key, bubbles: true, isComposing: true, cancelable: true });
    return field.dispatchEvent(event) && field === document.activeElement && field.value === '字号';
  })`, 'Composition keys stay with the IME');
  await focus('ArrowDown', results + '[0]');
  await focus('ArrowDown', results + '[1]');
  await focus('ArrowUp', results + '[0]');
  await focus('ArrowUp', query);
  await focus('ArrowUp', results + '[2]');
  await focus('ArrowDown', query);
  await focus('ArrowDown', results + '[0]');
  await focus('ArrowDown', results + '[1]');
  await review.screenshot('settings-search-keyboard');
  await review.key('Enter');
  await review.waitFor('document.activeElement.id === "pd-code-font"');
  await review.assert(activeVisible, 'Search navigation reveals the selected category');
  await review.evaluate(`void (${content}.scrollTop = ${content}.scrollHeight)`);
  await review.clickText('.pd-settings-nav button', '常规');
  await review.assert(`${content}.scrollTop === 0`, 'A new category starts at its heading');

  await review.viewport(680, 520);
  await review.assert(`document.querySelector('.pd-settings-sidebar').getBoundingClientRect().bottom <= ${content}.getBoundingClientRect().top + 1`, 'Narrow settings keep the full width available to each page');
  for (const label of ['常规', '对话', '外观', '通知与声音', '快捷键']) {
    await review.clickText('.pd-settings-nav button', label);
    await review.assert(activeVisible, `${label} is visible in the compact navigation bar`);
    await review.assert(`${content}.scrollWidth <= ${content}.clientWidth + 1 && ${content}.clientHeight > 200`, `${label} has room for its controls without horizontal scrolling`);
  }
  await review.key('f', { ctrl: true });
  await review.fill(input, '字号');
  await focus('ArrowUp', results + '[2]');
  await review.key('Enter');
  await review.waitFor('document.activeElement.id === "pd-command-font"');
  await review.assert(activeVisible, 'Keyboard search also reveals the current category on short windows');
  await review.screenshot('settings-narrow-font');
  await review.fill(input, '字号');
  await focus('ArrowDown', results + '[0]');
  await focus('Escape', query);
  await review.assert(`${query}.value === '' && !!document.querySelector('.pd-settings-nav')`, 'Escape clears results and keeps settings open');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog")');

  await review.reloadWithFixture(`localStorage.setItem('pi-desktop.ui-font-size.v1', '18'); localStorage.setItem('pi-desktop.locale', 'en-US');`);
  await review.click('.pd-settings-entry');
  await review.waitFor('Boolean(document.querySelector(".pd-settings-nav button"))');
  await review.clickText('.pd-settings-nav button', 'Chat');
  await review.assert(balancedMetrics, 'Larger English labels fit narrow windows without clipping');
  await review.evaluate(`document.querySelector('.pd-metrics-settings').scrollIntoView({block:'end'})`);
  await review.screenshot('settings-english-large');
}
