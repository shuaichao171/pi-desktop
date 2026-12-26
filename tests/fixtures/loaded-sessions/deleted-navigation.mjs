// node tests/fixtures/model-settings/run.mjs --run --scenario=../loaded-sessions/deleted-navigation.mjs
import { installLoadedSessionsFixture } from './scenarios.mjs';

export default async function deletedNavigation(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1440, 900);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`
    (${installLoadedSessionsFixture.toString()})();
    const { rows } = window.__loadedReview;
    const snapshot = window.__modelReview.snapshot;
    Object.assign(snapshot, { sessionId: rows[0].id, sessionPath: rows[0].path, status: 'idle', messages: [], activities: [], historyTotal: 0 });
    localStorage.setItem('pi-desktop:loaded-sessions', JSON.stringify(rows.map(row => ({ cwd: snapshot.cwd, path: row.path }))));
    window.piDesktop.deleteSession = async path => {
      const index = rows.findIndex(row => row.path === path);
      if (index < 0 || rows[index].id !== 'release-notes') throw new Error('Unexpected fixture deletion');
      rows.splice(index, 1);
    };
  `);
  const row = id => `.pd-session-item[data-session-path$="${id}.jsonl"] .pd-session-row`;
  const active = id => `document.querySelector('${row(id)}')?.getAttribute('aria-current') === 'page'`;
  const loaded = `document.querySelectorAll('.pd-loaded-session[data-loaded-kind="main"]').length`;
  await review.waitFor(`${loaded} === 3 && ${active('login-flow')}`);
  for (const id of ['release-notes', 'build-script']) {
    await review.click(row(id));
    await review.waitFor(`window.__modelReview.snapshot.sessionId === '${id}' && ${active(id)}`);
    await review.settle();
  }

  const point = await review.evaluate(`(() => {
    const bounds = document.querySelector('${row('release-notes')}').getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  })()`);
  await review.rightClick(point.x, point.y);
  await review.click('[role="menuitem"][data-shortcut="Delete"]');
  await review.click('dialog.pd-session-delete-dialog[open] footer .is-danger');
  await review.waitFor(`${loaded} === 2 && window.__loadedReview.unloads.some(path => path.endsWith('release-notes.jsonl'))`);
  await review.assert(`!JSON.parse(localStorage.getItem('pi-desktop:loaded-sessions')).some(entry => entry.path.endsWith('release-notes.jsonl'))`, 'The deleted conversation is no longer persisted for startup');

  await review.click('.pd-history-back:not(:disabled)');
  await review.waitFor(active('login-flow'));
  await review.click('.pd-history-forward:not(:disabled)');
  await review.waitFor(active('build-script'));
  await review.assert(`window.__loadedReview.switches.map(path => path.split('\\\\').pop()).join(',') === 'release-notes.jsonl,build-script.jsonl,login-flow.jsonl,build-script.jsonl'`, 'Back and Forward skip the deleted file without attempting to load it');
  await review.key('Tab', { ctrl: true });
  await review.waitFor(`Boolean(document.querySelector('[data-loaded-switcher]'))`);
  await review.assert(`document.querySelector('[data-loaded-switcher] [aria-selected="true"]')?.textContent.includes('调研登录流程') && !document.querySelector('[data-loaded-switcher]').textContent.includes('整理发布说明')`, 'Ctrl+Tab offers the surviving conversation and omits the deleted one');
  await review.screenshot('loaded-deleted-navigation');
  await review.key('Escape');
  await review.key('Control');
}
