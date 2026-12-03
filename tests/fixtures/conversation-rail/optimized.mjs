// Run after building the renderer:
// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-rail/optimized.mjs
export default async function optimizedConversationRail(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1440, 1000);
  await review.reducedMotion(false);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const state = window.__optimizedRail = {};
    state.publish = count => {
      const messages = Array.from({ length: count }, (_, index) => [
        { id: 'optimized-user-' + index, order: index * 2, role: 'user', text: '问题 ' + (index + 1) + '：检查历史导航', status: 'done' },
        { id: 'optimized-answer-' + index, order: index * 2 + 1, role: 'assistant', text: '回答 ' + (index + 1) + '：保持定位与预览同步。', status: 'done' },
      ]).flat();
      Object.assign(fixture.snapshot, { messages, activities: [], runs: [], historyTotal: messages.length, error: null, status: 'idle' });
      fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    state.visibleUsers = () => {
      const scroll = document.querySelector('.pd-transcript');
      const bounds = scroll.getBoundingClientRect();
      return [...scroll.querySelectorAll('.pd-message-row.is-user[data-message-id]')].filter(row => {
        const rect = row.getBoundingClientRect();
        return rect.height > 0 && rect.top >= bounds.top + 17 && rect.bottom <= bounds.bottom - 1;
      }).map(row => row.dataset.messageId);
    };
    state.highlighted = () => [...document.querySelectorAll('.pd-conv-rail-item[aria-current=true]')].map(marker => marker.dataset.railId);
    state.hasVisibleHighlights = () => {
      const visible = state.visibleUsers();
      return visible.length >= 2 && visible.every(id => state.highlighted().includes(id));
    };
    state.previewTitle = () => document.querySelector('.pd-conv-rail-preview-title')?.textContent ?? null;
    state.marker = index => document.querySelector('[data-rail-id="optimized-user-' + index + '"]');
    state.publish(12);
  })()`);
  await review.waitFor('Boolean(document.querySelector(".pd-conversation-summary-btn"))');
  await review.record('rail-layout-before-summary-dismissed', `(() => {
    const scroll = document.querySelector('.pd-transcript');
    const column = scroll?.querySelector('.pd-message-column');
    return {
      summaryExpanded: document.querySelector('.pd-conversation-summary-btn').getAttribute('aria-expanded'),
      transcriptWidth: scroll?.getBoundingClientRect().width,
      contentGap: column && column.getBoundingClientRect().left - scroll.getBoundingClientRect().left,
      markers: document.querySelectorAll('.pd-conv-rail-item').length,
    };
  })()`);
  if (await review.evaluate('document.querySelector(".pd-conversation-summary-btn").getAttribute("aria-expanded") === "true"')) {
    await review.click('.pd-conversation-summary-btn');
  }
  // The wide summary reserves 300 px; let its closing transition release that
  // space before expecting the question rail to have sufficient left clearance.
  await review.screenshot('rail-layout-after-summary-dismissed');
  await review.waitFor('document.querySelectorAll(".pd-conv-rail-item").length === 12');
  await review.evaluate('document.querySelector(".pd-transcript").scrollTop = 0');
  await review.waitFor('window.__optimizedRail.hasVisibleHighlights()');
  await review.assert('window.__optimizedRail.highlighted().length > 1', 'All fully visible questions receive highlights rather than only one reading-line marker');
  await review.record('rail-visible-range-top', '({ visible: window.__optimizedRail.visibleUsers(), highlighted: window.__optimizedRail.highlighted() })');
  await review.screenshot('rail-visible-range-top');
  await review.evaluate(`(() => {
    const scroll = document.querySelector('.pd-transcript');
    const row = scroll.querySelector('[data-message-id="optimized-user-5"]');
    window.__optimizedRail.beforeScroll = window.__optimizedRail.visibleUsers();
    scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 20;
  })()`);
  await review.waitFor('window.__optimizedRail.hasVisibleHighlights() && !window.__optimizedRail.visibleUsers().some(id => window.__optimizedRail.beforeScroll.includes(id))');
  await review.assert('!window.__optimizedRail.highlighted().includes("optimized-user-0")', 'Scrolling clears highlights from questions above the viewport');

  await review.evaluate('window.__optimizedRail.marker(5).focus()');
  await review.waitFor('window.__optimizedRail.previewTitle()?.startsWith("问题 6：") === true');
  await review.assert(`(() => {
    const marker = window.__optimizedRail.marker(5);
    const describedBy = marker.getAttribute('aria-describedby');
    const tooltip = describedBy && document.getElementById(describedBy);
    return Boolean(tooltip && tooltip.matches('.pd-conv-rail-preview[role=tooltip]'));
  })()`, 'The focused question links to its actual tooltip for assistive technology');
  await review.key('Escape');
  await review.assert('window.__optimizedRail.previewTitle() === null && document.activeElement === window.__optimizedRail.marker(5)', 'Escape dismisses the preview without moving keyboard focus');
  await review.assert('!window.__optimizedRail.marker(5).hasAttribute("aria-describedby")', 'A dismissed preview leaves no stale accessible description');

  // Put the real anchor at the viewport edge to exercise collision handling.
  // This fixture-only position also covers rails in a pane near the right edge.
  await review.evaluate(`(() => {
    document.activeElement.blur();
    const rail = document.querySelector('.pd-conv-rail');
    window.__optimizedRail.originalStyle = rail.getAttribute('style');
    Object.assign(rail.style, { position: 'fixed', left: 'auto', right: '8px', top: 'auto', bottom: '8px', transform: 'none' });
    window.__optimizedRail.marker(11).focus();
  })()`);
  await review.waitFor('window.__optimizedRail.previewTitle()?.startsWith("问题 12：") === true');
  await review.screenshot('rail-preview-viewport-edge');
  await review.assert(`(() => {
    const rect = document.querySelector('.pd-conv-rail-preview').getBoundingClientRect();
    return rect.left >= 7 && rect.top >= 7 && rect.right <= innerWidth - 7 && rect.bottom <= innerHeight - 7;
  })()`, 'Measured preview stays within all four viewport edges');
  await review.evaluate(`(() => {
    document.activeElement.blur();
    const rail = document.querySelector('.pd-conv-rail');
    const original = window.__optimizedRail.originalStyle;
    if (original === null) rail.removeAttribute('style'); else rail.setAttribute('style', original);
    window.__optimizedRail.publish(100);
  })()`);
  await review.waitFor('document.querySelectorAll(".pd-conv-rail-item").length === 100');
  await review.evaluate('window.__optimizedRail.marker(85).focus()');
  await review.waitFor('window.__optimizedRail.previewTitle()?.startsWith("问题 86：") === true');
  await review.evaluate('document.querySelector(".pd-conv-rail-list").scrollTop = 0');
  await review.waitFor('window.__optimizedRail.previewTitle() === null');
  await review.assert('!window.__optimizedRail.marker(85).hasAttribute("aria-describedby")', 'Scrolling the previewed marker out of the rail dismisses its stale floating preview');

  await review.evaluate(`(() => {
    document.activeElement?.blur();
    document.querySelector('.pd-transcript').scrollTop = 0;
  })()`);
  const point = index => review.evaluate(`(() => {
    const marker = window.__optimizedRail.marker(${index});
    const rect = marker.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, right: rect.right };
  })()`);
  // Real pointer capture should tolerate horizontal hand movement while scrubbing.
  let press = await point(3);
  await review.mouseDown(press.x, press.y);
  const target = await point(20);
  await review.mouseMove(target.right + 90, target.y);
  await review.waitFor('window.__optimizedRail.previewTitle()?.startsWith("问题 21：") === true');
  await review.assert('document.querySelector(".pd-conv-rail-item[data-previewed=true]")?.dataset.railId === "optimized-user-20"', 'Captured scrubbing follows the vertical target even when the pointer moves sideways outside the rail');
  await review.mouseUp();
  await review.settle();
  await review.assert(`(() => {
    const scroll = document.querySelector('.pd-transcript');
    const row = scroll.querySelector('[data-message-id="optimized-user-20"]');
    if (!row || scroll.scrollTop <= 0) return false;
    const bounds = scroll.getBoundingClientRect(), rect = row.getBoundingClientRect();
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  })()`, 'Releasing an off-axis scrub leaves the requested virtualized question visible');
  await review.assert('window.__optimizedRail.previewTitle() === null', 'Releasing outside the rail dismisses the scrub preview');
  await review.screenshot('rail-off-axis-scrub-target');

  await review.evaluate(`(() => {
    document.activeElement?.blur();
    document.querySelector('.pd-conv-rail-list').scrollTop = 0;
    document.addEventListener('pointerdown', event => {
      window.__optimizedRail.pressDuringUpdate = { pointerId: event.pointerId, marker: event.target.closest('[data-rail-id]') };
    }, { once: true, capture: true });
  })()`);
  press = await point(3);
  await review.mouseDown(press.x, press.y);
  const updatedTarget = await point(4);
  await review.mouseMove(updatedTarget.x, updatedTarget.y);
  await review.waitFor('window.__optimizedRail.previewTitle()?.startsWith("问题 5：") === true');
  await review.assert(`(() => {
    const press = window.__optimizedRail.pressDuringUpdate;
    return press.marker.hasPointerCapture(press.pointerId);
  })()`, 'The pressed marker owns pointer capture before a history update');
  await review.evaluate('window.__optimizedRail.publish(101)');
  await review.waitFor('document.querySelectorAll(".pd-conv-rail-item").length === 101');
  await review.waitFor(`(() => {
    const press = window.__optimizedRail.pressDuringUpdate;
    return !press.marker.hasPointerCapture(press.pointerId);
  })()`);
  await review.assert('window.__optimizedRail.previewTitle() === null', 'Updating the message index clears the old drag preview');
  await review.evaluate('window.__optimizedRail.beforeUpdatedRelease = document.querySelector(".pd-transcript").scrollTop');
  await review.mouseUp();
  await review.settle();
  await review.assert('Math.abs(document.querySelector(".pd-transcript").scrollTop - window.__optimizedRail.beforeUpdatedRelease) < 1', 'Releasing after a history update does not click or jump back to the originally pressed question');
}
